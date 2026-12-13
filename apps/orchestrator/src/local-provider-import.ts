import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PiManagedModel, PiManagedProvider } from "@joko/adapter-pi";
import type { OperationalStore } from "@joko/store";

import type {
  CredentialManager,
  ManagedProviderRuntimeInput,
  ProviderCatalogManager
} from "./credential-manager.js";

export type LocalProviderSource = "alma" | "cc-switch" | "claude-code" | "codex" | "opencode";
export type LocalProviderAgent = "claude-code" | "codex" | "pi";
export type LocalProviderWireProtocol =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-chat"
  | "google-generative-ai";
export type LocalProviderIssue =
  | "missing"
  | "readFailed"
  | "invalid"
  | "limit"
  | "unsupported"
  | "needsInput"
  | "changed"
  | "duplicate";

export interface LocalSourceModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly reasoning?: boolean;
  readonly supportsImageInput?: boolean;
}

export interface LocalEndpoint {
  readonly agent: LocalProviderAgent;
  readonly protocol?: LocalProviderWireProtocol;
  readonly baseUrl: string;
  readonly apiKey?: string;
  headers?: Record<string, string>;
  models: LocalSourceModel[];
  requestPath?: string;
  modelsUrl?: string;
}

export interface LocalSourceEntry {
  readonly ref: string;
  readonly name: string;
  endpoints: LocalEndpoint[];
  issue?: LocalProviderIssue;
  disabled?: boolean;
}

export interface LocalSourceResult {
  readonly source: LocalProviderSource;
  readonly entries: readonly LocalSourceEntry[];
  readonly issue?: LocalProviderIssue;
}

export interface LocalSourceContext {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface LocalProviderImportEndpointView {
  readonly agent: LocalProviderAgent;
  readonly protocol?: LocalProviderWireProtocol;
  readonly baseUrl: string;
  readonly hasCredential: boolean;
  readonly modelCount: number;
  readonly modelIds: readonly string[];
}

export interface LocalProviderImportItemView {
  readonly importId: string;
  readonly source: LocalProviderSource;
  readonly name: string;
  readonly issue?: LocalProviderIssue;
  readonly disabled?: boolean;
  readonly endpoints: readonly LocalProviderImportEndpointView[];
}

export interface LocalProviderImportScanView {
  readonly items: readonly LocalProviderImportItemView[];
  readonly sources: readonly { readonly source: LocalProviderSource; readonly issue?: LocalProviderIssue }[];
}

export interface LocalProviderImportEditInput {
  readonly name: string;
  readonly endpoints: readonly {
    readonly baseUrl: string;
    readonly protocol: LocalProviderWireProtocol;
    readonly apiKey?: string;
  }[];
}

export interface LocalProviderImportConfirmResult {
  readonly importId: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly backendIds: readonly string[];
}

export const LOCAL_SOURCE_LIMIT = 50;
export const LOCAL_SOURCE_IDS: readonly LocalProviderSource[] = [
  "alma",
  "cc-switch",
  "claude-code",
  "codex",
  "opencode"
];

const FILE_LIMIT = 4 * 1024 * 1024;
const IMPORT_TTL_MS = 10 * 60_000;
const MAX_DRAFTS = 128;
const MAX_API_KEY_LENGTH = 4 * 1024;
const MAX_TEXT_LENGTH = 2 * 1024;
const MAX_HEADERS_PER_ENDPOINT = 24;
const PROTOCOLS: readonly LocalProviderWireProtocol[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-chat",
  "google-generative-ai"
];
const AUTH_HEADER_RE = /^(authorization|x-api-key|api-key|x-goog-api-key)$/iu;
const FORBIDDEN_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "trailer",
  "te",
  "proxy-authorization"
]);

const OFFICIAL_PROVIDERS: Readonly<Record<string, readonly [string, LocalProviderWireProtocol]>> = {
  anthropic: ["https://api.anthropic.com", "anthropic-messages"],
  openai: ["https://api.openai.com/v1", "openai-responses"],
  google: ["https://generativelanguage.googleapis.com/v1beta", "google-generative-ai"],
  deepseek: ["https://api.deepseek.com/v1", "openai-chat"],
  openrouter: ["https://openrouter.ai/api/v1", "openai-chat"],
  xai: ["https://api.x.ai/v1", "openai-chat"]
};

const DEFAULT_FALLBACK_MODEL_BY_WIRE: Readonly<Record<LocalProviderWireProtocol, { readonly id: string; readonly name: string }>> = {
  "anthropic-messages": { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  "openai-responses": { id: "gpt-5.4", name: "GPT-5.4" },
  "openai-chat": { id: "gpt-4o", name: "GPT-4o" },
  "google-generative-ai": { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }
};

type ObjectMap = Record<string, unknown>;

const obj = (v: unknown): ObjectMap =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as ObjectMap) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const first = (...values: unknown[]): string => values.map(str).find((value) => value.length > 0) ?? "";

class SourceError extends Error {
  constructor(readonly issue: LocalProviderIssue) {
    super(issue);
  }
}

export class LocalProviderImportError extends Error {
  constructor(readonly code: LocalProviderIssue | "expired" | "not_found" | "conflict" | "no_backend", message: string) {
    super(message);
    this.name = "LocalProviderImportError";
  }
}

let capturedClaudeConfigDir: string | undefined;

export function captureLocalImportClaudeConfigDir(value: string | undefined): void {
  if (value && value.trim()) capturedClaudeConfigDir = value;
}

export function defaultLocalSourceContext(): LocalSourceContext {
  return {
    home: homedir(),
    platform: process.platform,
    env: {
      CLAUDE_CONFIG_DIR: capturedClaudeConfigDir ?? process.env["CLAUDE_CONFIG_DIR"],
      CODEX_HOME: process.env["CODEX_HOME"],
      XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"],
      XDG_DATA_HOME: process.env["XDG_DATA_HOME"],
      APPDATA: process.env["APPDATA"]
    }
  };
}

/** Strips JSONC line/block comments and trailing commas without altering string literals. */
export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/u.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

export function parseStaticJson(text: string): unknown {
  return JSON.parse(stripJsonComments(text));
}

/**
 * Bounded pure-TypeScript TOML parser sufficient for Codex `config.toml`
 * (tables, array-of-tables, dotted/quoted keys, inline tables, arrays, strings, numbers, booleans).
 */
export function parseSimpleToml(rawInput: string): ObjectMap {
  const text = rawInput.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
  const root: ObjectMap = {};
  let current: ObjectMap = root;
  const lines = text.split("\n");

  const splitKeyPath = (rawPath: string): string[] => {
    const parts: string[] = [];
    let i = 0;
    const len = rawPath.length;
    while (i < len) {
      while (i < len && /\s/u.test(rawPath[i]!)) i++;
      if (i >= len) break;
      const ch = rawPath[i]!;
      if (ch === "\"" || ch === "'") {
        const quote = ch;
        i++;
        let token = "";
        let closed = false;
        while (i < len) {
          const c = rawPath[i]!;
          if (quote === "\"" && c === "\\") {
            i++;
            token += decodeTomlEscape(rawPath, i);
            i += rawPath[i] === "u" ? 5 : rawPath[i] === "U" ? 9 : 1;
            continue;
          }
          if (c === quote) {
            i++;
            closed = true;
            break;
          }
          token += c;
          i++;
        }
        if (!closed) throw new SourceError("invalid");
        parts.push(token);
      } else {
        let start = i;
        while (i < len && /[A-Za-z0-9_-]/u.test(rawPath[i]!)) i++;
        if (i === start) throw new SourceError("invalid");
        parts.push(rawPath.slice(start, i));
      }
      while (i < len && /\s/u.test(rawPath[i]!)) i++;
      if (i < len) {
        if (rawPath[i] !== ".") throw new SourceError("invalid");
        i++;
      }
    }
    if (parts.length === 0) throw new SourceError("invalid");
    return parts;
  };

  const decodeTomlEscape = (source: string, idx: number): string => {
    const esc = source[idx];
    switch (esc) {
      case "\"": return "\"";
      case "\\": return "\\";
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "u": {
        const hex = source.slice(idx + 1, idx + 5);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) throw new SourceError("invalid");
        return String.fromCodePoint(parseInt(hex, 16));
      }
      case "U": {
        const hex = source.slice(idx + 1, idx + 9);
        if (!/^[0-9a-fA-F]{8}$/u.test(hex)) throw new SourceError("invalid");
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default:
        throw new SourceError("invalid");
    }
  };

  const stripLineComment = (line: string): string => {
    let quote: "\"" | "'" | null = null;
    let escape = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote === "\"") {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === "\"") quote = null;
      } else if (quote === "'") {
        if (ch === "'") quote = null;
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === "#") {
        return line.slice(0, i);
      }
    }
    return line;
  };

  const ensureTable = (base: ObjectMap, segments: readonly string[]): ObjectMap => {
    let target = base;
    for (const seg of segments) {
      const existing = target[seg];
      if (existing === undefined) {
        const created: ObjectMap = {};
        target[seg] = created;
        target = created;
      } else if (Array.isArray(existing) && existing.length > 0 && typeof existing[existing.length - 1] === "object") {
        target = existing[existing.length - 1] as ObjectMap;
      } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        target = existing as ObjectMap;
      } else {
        throw new SourceError("invalid");
      }
    }
    return target;
  };

  const parseValue = (src: string, start: number): [unknown, number] => {
    let i = start;
    while (i < src.length && /[\s\n]/u.test(src[i]!)) i++;
    if (i >= src.length) throw new SourceError("invalid");
    const ch = src[i]!;
    if (ch === "\"") {
      if (src.startsWith("\"\"\"", i)) {
        i += 3;
        if (src[i] === "\n") i++;
        const end = src.indexOf("\"\"\"", i);
        if (end < 0) throw new SourceError("invalid");
        return [src.slice(i, end), end + 3];
      }
      i++;
      let out = "";
      while (i < src.length) {
        const c = src[i]!;
        if (c === "\\") {
          i++;
          out += decodeTomlEscape(src, i);
          i += src[i] === "u" ? 5 : src[i] === "U" ? 9 : 1;
          continue;
        }
        if (c === "\"") return [out, i + 1];
        out += c;
        i++;
      }
      throw new SourceError("invalid");
    }
    if (ch === "'") {
      if (src.startsWith("'''", i)) {
        i += 3;
        if (src[i] === "\n") i++;
        const end = src.indexOf("'''", i);
        if (end < 0) throw new SourceError("invalid");
        return [src.slice(i, end), end + 3];
      }
      i++;
      const end = src.indexOf("'", i);
      if (end < 0) throw new SourceError("invalid");
      return [src.slice(i, end), end + 1];
    }
    if (ch === "[") {
      i++;
      const arr: unknown[] = [];
      while (i < src.length) {
        while (i < src.length && /[\s\n]/u.test(src[i]!)) i++;
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        if (src[i] === "]") return [arr, i + 1];
        const [item, nextIdx] = parseValue(src, i);
        arr.push(item);
        i = nextIdx;
        while (i < src.length && /[\s\n]/u.test(src[i]!)) i++;
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          while (i < src.length && /[\s\n]/u.test(src[i]!)) i++;
        }
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "]") return [arr, i + 1];
        throw new SourceError("invalid");
      }
      throw new SourceError("invalid");
    }
    if (ch === "{") {
      i++;
      const table: ObjectMap = {};
      while (i < src.length) {
        while (i < src.length && /\s/u.test(src[i]!)) i++;
        if (src[i] === "}") return [table, i + 1];
        const eqIdx = findUnquotedChar(src, "=", i);
        if (eqIdx < 0) throw new SourceError("invalid");
        const keySegments = splitKeyPath(src.slice(i, eqIdx).trim());
        const [val, nextIdx] = parseValue(src, eqIdx + 1);
        const parent = ensureTable(table, keySegments.slice(0, -1));
        parent[keySegments[keySegments.length - 1]!] = val;
        i = nextIdx;
        while (i < src.length && /\s/u.test(src[i]!)) i++;
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "}") return [table, i + 1];
        throw new SourceError("invalid");
      }
      throw new SourceError("invalid");
    }
    let end = i;
    while (end < src.length && !/[\s,\}\]\n#]/u.test(src[end]!)) end++;
    const token = src.slice(i, end);
    if (token === "true") return [true, end];
    if (token === "false") return [false, end];
    const cleanNum = token.replace(/_/gu, "");
    if (/^[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/u.test(cleanNum)) {
      const parsed = Number(cleanNum);
      if (Number.isFinite(parsed)) return [parsed, end];
    }
    throw new SourceError("invalid");
  };

  const findUnquotedChar = (source: string, targetChar: string, from: number): number => {
    let quote: "\"" | "'" | null = null;
    let escape = false;
    for (let i = from; i < source.length; i++) {
      const c = source[i]!;
      if (quote === "\"") {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === "\"") quote = null;
      } else if (quote === "'") {
        if (c === "'") quote = null;
      } else if (c === "\"" || c === "'") {
        quote = c;
      } else if (c === targetChar) {
        return i;
      }
    }
    return -1;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const stripped = stripLineComment(lines[lineIdx]!).trim();
    if (!stripped) continue;
    if (stripped.startsWith("[[")) {
      if (!stripped.endsWith("]]")) throw new SourceError("invalid");
      const segments = splitKeyPath(stripped.slice(2, -2).trim());
      const parent = ensureTable(root, segments.slice(0, -1));
      const leaf = segments[segments.length - 1]!;
      const existing = parent[leaf];
      const nextItem: ObjectMap = {};
      if (existing === undefined) parent[leaf] = [nextItem];
      else if (Array.isArray(existing)) existing.push(nextItem);
      else throw new SourceError("invalid");
      current = nextItem;
      continue;
    }
    if (stripped.startsWith("[")) {
      if (!stripped.endsWith("]")) throw new SourceError("invalid");
      const segments = splitKeyPath(stripped.slice(1, -1).trim());
      current = ensureTable(root, segments);
      continue;
    }
    const eqIdx = findUnquotedChar(stripped, "=", 0);
    if (eqIdx < 1) throw new SourceError("invalid");
    const keySegments = splitKeyPath(stripped.slice(0, eqIdx).trim());
    let valueChunk = stripped.slice(eqIdx + 1).trim();
    // Gather multiline arrays or multiline strings if unclosed
    let openBrackets = countUnquotedBrackets(valueChunk);
    const tripleDouble = valueChunk.startsWith("\"\"\"") && valueChunk.indexOf("\"\"\"", 3) < 0;
    const tripleSingle = valueChunk.startsWith("'''") && valueChunk.indexOf("'''", 3) < 0;
    if (tripleDouble || tripleSingle) {
      const delim = tripleDouble ? "\"\"\"" : "'''";
      while (lineIdx + 1 < lines.length) {
        lineIdx++;
        valueChunk += "\n" + lines[lineIdx]!;
        if (valueChunk.indexOf(delim, 3) >= 0) break;
      }
    } else {
      while (openBrackets > 0 && lineIdx + 1 < lines.length) {
        lineIdx++;
        const nextLine = stripLineComment(lines[lineIdx]!);
        valueChunk += "\n" + nextLine;
        openBrackets = countUnquotedBrackets(valueChunk);
      }
    }
    const [val, endIdx] = parseValue(valueChunk, 0);
    const trailing = valueChunk.slice(endIdx).trim();
    if (trailing.length > 0 && !trailing.startsWith("#")) throw new SourceError("invalid");
    const target = ensureTable(current, keySegments.slice(0, -1));
    target[keySegments[keySegments.length - 1]!] = val;
  }

  return root;
}

function countUnquotedBrackets(source: string): number {
  let depth = 0;
  let quote: "\"" | "'" | null = null;
  let escape = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quote === "\"") {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === "\"") quote = null;
    } else if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "\"" || c === "'") {
      quote = c;
    } else if (c === "[") {
      depth++;
    } else if (c === "]") {
      depth--;
    }
  }
  return depth;
}

async function readBoundedTextFile(filePath: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > FILE_LIMIT) throw new SourceError("limit");
    const buffer = Buffer.alloc(FILE_LIMIT + 1);
    let total = 0;
    while (total < buffer.length) {
      const result = await handle.read(buffer, total, buffer.length - total, null);
      if (!result.bytesRead) break;
      total += result.bytesRead;
    }
    if (total > FILE_LIMIT) throw new SourceError("limit");
    const bytes = buffer.subarray(0, total);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new SourceError("invalid");
    return text.replace(/^\uFEFF/u, "");
  } finally {
    await handle.close();
  }
}

async function readJsonObject(filePath: string): Promise<ObjectMap> {
  const parsed = parseStaticJson(await readBoundedTextFile(filePath));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SourceError("invalid");
  return parsed as ObjectMap;
}

async function queryReadOnlySqlite(filePath: string, sql: string): Promise<ObjectMap[]> {
  const handle = await open(filePath, constants.O_RDONLY);
  try {
    if (!(await handle.stat()).isFile()) throw new SourceError("invalid");
  } finally {
    await handle.close();
  }
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const rows: ObjectMap[] = [];
    let bytes = 0;
    for (const raw of db.prepare(sql).iterate()) {
      const row = raw as ObjectMap;
      bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
      if (rows.length >= LOCAL_SOURCE_LIMIT || bytes > FILE_LIMIT) throw new SourceError("limit");
      rows.push(row);
    }
    return rows;
  } finally {
    db.close();
  }
}

function parseModels(value: unknown): LocalSourceModel[] {
  if (typeof value === "string") {
    try {
      return parseModels(JSON.parse(value));
    } catch {
      return value.trim() ? [{ id: value.trim(), name: value.trim() }] : [];
    }
  }
  const pairs = Array.isArray(value)
    ? value.map((v) => [str(v) || str(obj(v).id), obj(v)] as const)
    : Object.entries(obj(value));
  if (pairs.length > 10_000) throw new SourceError("limit");
  const deduped = new Map<string, LocalSourceModel>();
  for (const [rawId, row] of pairs) {
    const id = rawId.trim();
    if (!id || id.length > 256) continue;
    const m = obj(row);
    const limit = obj(m.limit);
    const context = typeof m.contextWindow === "number"
      ? m.contextWindow
      : typeof m.context_window === "number"
        ? m.context_window
        : typeof limit.context === "number"
          ? limit.context
          : undefined;
    const maxTokens = typeof m.maxTokens === "number"
      ? m.maxTokens
      : typeof m.maxOutputTokens === "number"
        ? m.maxOutputTokens
        : typeof limit.output === "number"
          ? limit.output
          : undefined;
    deduped.set(id, {
      id,
      name: (str(m.name) || id).slice(0, 256),
      ...(context !== undefined && Number.isInteger(context) && context > 0 ? { contextWindow: context } : {}),
      ...(maxTokens !== undefined && Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
      ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
      ...(typeof m.supportsImageInput === "boolean" ? { supportsImageInput: m.supportsImageInput } : {})
    });
  }
  return [...deduped.values()];
}

function parseHeaders(value: unknown): Record<string, string> | undefined {
  if (typeof value === "string" && value.trim()) value = parseStaticJson(value);
  if (value === undefined || value === "" || value === null) return undefined;
  const map = obj(value);
  if (Array.isArray(value) || typeof value !== "object" || Object.values(map).some((v) => typeof v !== "string")) {
    throw new SourceError("unsupported");
  }
  const entries = Object.entries(map);
  if (entries.length === 0) return undefined;
  if (entries.length > MAX_HEADERS_PER_ENDPOINT) throw new SourceError("limit");
  const out: Record<string, string> = {};
  for (const [k, v] of entries) out[k] = str(v);
  return out;
}

function parseWireProtocol(value: unknown): LocalProviderWireProtocol | undefined {
  const v = str(value).trim();
  if (["anthropic", "anthropic-messages", "@ai-sdk/anthropic"].includes(v)) return "anthropic-messages";
  if (["responses", "openai-responses", "@ai-sdk/openai"].includes(v)) return "openai-responses";
  if (["chat", "openai", "openai-chat", "openai-completions", "@ai-sdk/openai-compatible"].includes(v)) return "openai-chat";
  if (["gemini", "google-generative-ai", "@ai-sdk/google"].includes(v)) return "google-generative-ai";
  return undefined;
}

function makeEndpoint(
  agent: LocalProviderAgent,
  baseUrl: string,
  protocol?: LocalProviderWireProtocol,
  apiKey?: string,
  rawModels?: unknown,
  rawHeaders?: unknown
): LocalEndpoint {
  const parsedHeaders = rawHeaders !== undefined ? parseHeaders(rawHeaders) : undefined;
  return {
    agent,
    baseUrl,
    ...(protocol === undefined ? {} : { protocol }),
    ...(apiKey ? { apiKey } : {}),
    ...(parsedHeaders ? { headers: parsedHeaders } : {}),
    models: parseModels(rawModels)
  };
}

function claudeStaticModels(value: unknown, env: ObjectMap): string[] {
  const id = str(value).trim();
  const alias = id.replace(/\[1m\]$/u, "");
  if (!id || ["default", "inherit"].includes(alias)) return [];
  if (alias === "opusplan") {
    return ["opus", "sonnet"].flatMap((family) => claudeStaticModels(family, env));
  }
  const family = alias === "best" ? "opus" : alias;
  if (["opus", "sonnet", "haiku", "fable"].includes(family)) {
    const mapped = str(env[`ANTHROPIC_DEFAULT_${family.toUpperCase()}_MODEL`]).trim();
    const cleaned = mapped.replace(/\[1m\]$/u, "");
    return cleaned && !["default", "inherit", "opusplan", "best", "opus", "sonnet", "haiku", "fable"].includes(cleaned)
      ? [cleaned]
      : [];
  }
  return [alias];
}

function hasClaudeStaticAuthHeaders(env: ObjectMap): boolean {
  return str(env.ANTHROPIC_CUSTOM_HEADERS)
    .split("\n")
    .filter(Boolean)
    .some((row) => {
      const idx = row.indexOf(":");
      if (idx < 1) return false;
      const key = row.slice(0, idx).trim();
      const val = row.slice(idx + 1).trim();
      return AUTH_HEADER_RE.test(key) && Boolean(val);
    });
}

function parseClaudeEntry(ref: string, name: string, config: ObjectMap): LocalSourceEntry {
  const env = obj(config.env);
  const base =
    first(env.ANTHROPIC_BASE_URL) ||
    (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ? "https://api.anthropic.com" : "");
  const token = str(env.ANTHROPIC_AUTH_TOKEN);
  const key = str(env.ANTHROPIC_API_KEY);
  const ms = [
    first(env.ANTHROPIC_MODEL, config.model),
    ...[
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL"
    ].map((k) => env[k])
  ].flatMap((v) => claudeStaticModels(v, env));
  const authHeader = token ? { Authorization: `Bearer ${token}` } : undefined;
  const ep = makeEndpoint("claude-code", base, "anthropic-messages", token ? undefined : key, ms, authHeader);
  if (env.ANTHROPIC_CUSTOM_HEADERS) {
    const extra: Record<string, string> = {};
    for (const row of str(env.ANTHROPIC_CUSTOM_HEADERS).split("\n").filter(Boolean)) {
      const idx = row.indexOf(":");
      if (idx < 1) throw new SourceError("unsupported");
      const k = row.slice(0, idx).trim();
      if (Object.keys(extra).some((existing) => existing.toLowerCase() === k.toLowerCase())) {
        throw new SourceError("unsupported");
      }
      extra[k] = row.slice(idx + 1).trim();
    }
    ep.headers = { ...extra, ...authHeader };
  }
  return { ref, name, endpoints: [ep] };
}

function parseCodexEntries(config: ObjectMap, openAiKeyFromAuth = ""): LocalSourceEntry[] {
  const profiles = Object.values(obj(config.profiles)).map(obj);
  const entries: LocalSourceEntry[] = Object.entries(obj(config.model_providers)).map(([id, raw]) => {
    const p = obj(raw);
    const openAiKey =
      config.model_provider === id &&
      p.requires_openai_auth === true &&
      p.env_key === undefined &&
      p.auth === undefined
        ? openAiKeyFromAuth
        : "";
    const ms = [
      config.model_provider === id ? config.model : undefined,
      ...profiles
        .filter((profile) => (profile.model_provider ?? config.model_provider) === id)
        .map((profile) => profile.model)
    ].filter(Boolean);
    const ep = makeEndpoint(
      "codex",
      str(p.base_url),
      p.wire_api === undefined ? "openai-responses" : parseWireProtocol(p.wire_api),
      first(p.auth === undefined ? p.experimental_bearer_token : undefined, openAiKey),
      ms,
      p.http_headers
    );
    return {
      ref: id,
      name: str(p.name) || id,
      endpoints: [ep],
      ...(p.env_http_headers ? { issue: "unsupported" as const } : {})
    };
  });
  if (
    openAiKeyFromAuth &&
    (!config.model_provider || config.model_provider === "openai") &&
    !entries.some((entry) => entry.ref === "openai")
  ) {
    entries.push({
      ref: "openai",
      name: "OpenAI",
      endpoints: [
        makeEndpoint(
          "codex",
          "https://api.openai.com/v1",
          "openai-responses",
          openAiKeyFromAuth,
          config.model ? [config.model] : []
        )
      ]
    });
  }
  return entries;
}

function parseGenericCcSwitchEntry(ref: string, name: string, app: string, raw: ObjectMap): LocalSourceEntry[] {
  if (app === "claude" || app === "claude-desktop") return [parseClaudeEntry(ref, name, raw)];
  if (app === "codex") {
    return parseCodexEntries(obj(parseSimpleToml(str(raw.config))), str(obj(raw.auth).OPENAI_API_KEY)).map((entry) => ({
      ...entry,
      ref: `${ref}/${entry.ref}`,
      name
    }));
  }
  if (app === "gemini") {
    const env = obj(raw.env);
    const root = (str(env.GOOGLE_GEMINI_BASE_URL) || "https://generativelanguage.googleapis.com").replace(/\/+$/u, "");
    const base = /\/v1(?:beta)?$/u.test(root) ? root : `${root}/v1beta`;
    return [{
      ref,
      name,
      endpoints: [
        makeEndpoint(
          "pi",
          base,
          "google-generative-ai",
          first(env.GEMINI_API_KEY, env.GOOGLE_API_KEY),
          env.GEMINI_MODEL ? [env.GEMINI_MODEL] : []
        )
      ]
    }];
  }
  const opts = obj(raw.options);
  const wire = parseWireProtocol(first(raw.api, raw.npm, raw.type));
  const agent: LocalProviderAgent = app === "pi" ? "pi" : wire === "anthropic-messages" ? "claude-code" : "codex";
  const ep = makeEndpoint(
    agent,
    first(raw.baseUrl, raw.baseURL, raw.base_url, opts.baseURL, opts.baseUrl, opts.base_url),
    wire,
    first(raw.apiKey, raw.api_key, opts.apiKey),
    raw.models,
    raw.headers ?? opts.headers
  );
  const requestPath = first(raw.requestPath, opts.requestPath);
  const modelsUrl = first(raw.modelsUrl, opts.modelsUrl);
  if (requestPath) ep.requestPath = requestPath;
  if (modelsUrl) ep.modelsUrl = modelsUrl;
  return [{
    ref,
    name,
    endpoints: [ep],
    ...(agent === "pi" && requestPath ? { issue: "unsupported" as const } : {})
  }];
}

function configRoot(ctx: LocalSourceContext): string {
  if (ctx.platform === "darwin") return join(ctx.home, "Library", "Application Support");
  if (ctx.platform === "win32") return ctx.env["APPDATA"] || join(ctx.home, "AppData", "Roaming");
  return ctx.env["XDG_CONFIG_HOME"] || join(ctx.home, ".config");
}

function hasCredential(endpoint: LocalEndpoint): boolean {
  return Boolean(endpoint.apiKey) || Object.entries(endpoint.headers ?? {}).some(([k, v]) => AUTH_HEADER_RE.test(k) && Boolean(v));
}

async function readSourceEntries(source: LocalProviderSource, ctx: LocalSourceContext): Promise<LocalSourceEntry[]> {
  const cap = LOCAL_SOURCE_LIMIT + 1;
  if (source === "claude-code") {
    const cfg = await readJsonObject(join(ctx.env["CLAUDE_CONFIG_DIR"] || join(ctx.home, ".claude"), "settings.json"));
    const env = obj(cfg.env);
    if (
      !Object.keys(env).some((k) => ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].includes(k)) &&
      !hasClaudeStaticAuthHeaders(env)
    ) {
      if (cfg.apiKeyHelper) throw new SourceError("unsupported");
      return [];
    }
    const entry = parseClaudeEntry("settings", "Claude Code", cfg);
    if (cfg.apiKeyHelper && !entry.endpoints.some(hasCredential)) {
      throw new SourceError("unsupported");
    }
    return [entry];
  }

  if (source === "codex") {
    const dir = ctx.env["CODEX_HOME"] || join(ctx.home, ".codex");
    const config = parseSimpleToml(await readBoundedTextFile(join(dir, "config.toml")));
    let key = "";
    try {
      key = str((await readJsonObject(join(dir, "auth.json"))).OPENAI_API_KEY);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const entries = parseCodexEntries(config, key);
    const profiles = [config, ...Object.values(obj(config.profiles)).map(obj)];
    for (const profile of profiles) {
      if (!profile.model_catalog_json) continue;
      const id = str(profile.model_provider) || str(config.model_provider) || "openai";
      const target = entries.find((e) => e.ref === id);
      if (!target || target.endpoints.length === 0) continue;
      const rawPath = str(profile.model_catalog_json);
      const fullPath = rawPath.startsWith("~/")
        ? join(ctx.home, rawPath.slice(2))
        : isAbsolute(rawPath)
          ? rawPath
          : resolve(dir, rawPath);
      const catalog = await readJsonObject(fullPath);
      if (!Array.isArray(catalog.models)) throw new SourceError("invalid");
      const catalogModels = parseModels(
        catalog.models.map((item) => ({ ...obj(item), id: str(obj(item).slug) || str(obj(item).id) }))
      );
      target.endpoints[0]!.models = [
        ...new Map([...target.endpoints[0]!.models, ...catalogModels].map((m) => [m.id, m])).values()
      ];
    }
    return entries;
  }

  if (source === "opencode") {
    let auth: ObjectMap = {};
    let sawAuth = false;
    try {
      auth = await readJsonObject(
        join(ctx.env["XDG_DATA_HOME"] || join(ctx.home, ".local", "share"), "opencode", "auth.json")
      );
      sawAuth = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let cfg: ObjectMap = {};
    let sawCfg = false;
    const dir = join(ctx.env["XDG_CONFIG_HOME"] || join(ctx.home, ".config"), "opencode");
    try {
      cfg = await readJsonObject(join(dir, "opencode.json"));
      sawCfg = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        cfg = await readJsonObject(join(dir, "opencode.jsonc"));
        sawCfg = true;
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException).code !== "ENOENT") throw inner;
      }
    }
    if (!sawAuth && !sawCfg) {
      const enoent = Object.assign(new Error("OpenCode configuration not found"), { code: "ENOENT" });
      throw enoent;
    }
    const providers = obj(cfg.provider);
    return [...new Set([...Object.keys(auth), ...Object.keys(providers)])]
      .filter((id) => obj(auth[id]).type === "api" || (!auth[id] && typeof obj(obj(providers[id]).options).apiKey === "string"))
      .map((id) => {
        const p = obj(providers[id]);
        const opts = obj(p.options);
        const known = OFFICIAL_PROVIDERS[id];
        const base = first(opts.baseURL, opts.baseUrl) || known?.[0] || "";
        const wire = parseWireProtocol(p.npm) ?? (p.npm ? undefined : known?.[1]);
        const key = first(opts.apiKey, obj(auth[id]).key);
        const dynamic = /\{(?:env|file):/u.test(key);
        return {
          ref: id,
          name: str(p.name) || id,
          endpoints: [
            makeEndpoint(
              wire === "anthropic-messages" ? "claude-code" : "pi",
              base,
              wire,
              dynamic ? "" : key,
              p.models,
              opts.headers
            )
          ]
        };
      });
  }

  if (source === "cc-switch") {
    const dir = join(ctx.home, ".cc-switch");
    let rows: ObjectMap[];
    try {
      rows = await queryReadOnlySqlite(
        join(dir, "cc-switch.db"),
        `SELECT id, app_type, name, substr(settings_config,1,4194305) AS settings_config FROM providers LIMIT ${cap}`
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const cfg = await readJsonObject(join(dir, "config.json"));
      rows = Object.entries(cfg).flatMap(([app, sec]) =>
        Object.entries(obj(obj(sec).providers)).map(([id, value]) => ({
          id,
          app_type: app,
          name: obj(value).name,
          settings_config: JSON.stringify(obj(value).settingsConfig)
        }))
      );
    }
    return rows.flatMap((row) => {
      try {
        return parseGenericCcSwitchEntry(
          `${str(row.app_type)}/${str(row.id)}`,
          str(row.name) || str(row.id),
          str(row.app_type),
          obj(parseStaticJson(str(row.settings_config)))
        );
      } catch {
        return [{
          ref: `${str(row.app_type)}/${str(row.id)}`,
          name: str(row.name) || "CC Switch",
          endpoints: [],
          issue: "invalid" as const
        }];
      }
    });
  }

  // source === "alma"
  const rows = await queryReadOnlySqlite(
    join(configRoot(ctx), "alma", "chat_threads.db"),
    `SELECT id,name,type,api_key,substr(models,1,4194305) AS models,base_url,enabled,api_format,is_response_api,substr(custom_headers,1,4194305) AS custom_headers FROM providers LIMIT ${cap}`
  );
  return rows.map((row) => {
    const type = str(row.type);
    const known = OFFICIAL_PROVIDERS[type];
    const format = str(row.api_format);
    const wire: LocalProviderWireProtocol | undefined =
      format === "anthropic" || type === "anthropic"
        ? "anthropic-messages"
        : format === "gemini" || type === "google"
          ? "google-generative-ai"
          : row.is_response_api || format === "openai-responses"
            ? "openai-responses"
            : format
              ? parseWireProtocol(format)
              : type === "openai"
                ? "openai-chat"
                : known?.[1] ?? (["custom", "openai-compatible"].includes(type) ? "openai-chat" : undefined);
    const result: LocalSourceEntry = {
      ref: str(row.id),
      name: str(row.name) || type,
      endpoints: [],
      disabled: row.enabled === 0
    };
    if (["acp", "copilot", "claude-subscription", "codex-subscription", "gemini-cli", "antigravity", "cursor", "azure"].includes(type)) {
      return { ...result, issue: "unsupported" };
    }
    try {
      result.endpoints = [
        makeEndpoint(
          wire === "anthropic-messages" ? "claude-code" : "pi",
          str(row.base_url) || known?.[0] || "",
          wire,
          str(row.api_key),
          row.models ? parseStaticJson(str(row.models)) : [],
          row.custom_headers
        )
      ];
    } catch {
      result.issue = "invalid";
    }
    return result;
  });
}

export async function readLocalProviderSource(
  source: LocalProviderSource,
  ctx: LocalSourceContext = defaultLocalSourceContext()
): Promise<LocalSourceResult> {
  try {
    const entries = await readSourceEntries(source, ctx);
    if (entries.length > LOCAL_SOURCE_LIMIT || Buffer.byteLength(JSON.stringify(entries), "utf8") > FILE_LIMIT) {
      throw new SourceError("limit");
    }
    const refs = entries.map((e) => e.ref);
    if (new Set(refs).size !== refs.length || refs.some((ref) => !ref || ref.length > 1024)) {
      throw new SourceError("invalid");
    }
    return { source, entries };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : "";
    return {
      source,
      entries: [],
      issue:
        error instanceof SourceError
          ? error.issue
          : code === "ENOENT"
            ? "missing"
            : code === "EACCES" || code === "EPERM" || code === "SQLITE_BUSY" || /SQLITE_BUSY|database is locked/iu.test(message)
              ? "readFailed"
              : "invalid"
    };
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([k, v]) => [k, canonicalValue(v)])
    );
  }
  return value;
}

export function localEntryVersion(entry: LocalSourceEntry): string {
  return createHash("sha256").update(JSON.stringify(canonicalValue(entry))).digest("hex");
}

function safePublicUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
      ? parsed.toString()
      : "";
  } catch {
    return "";
  }
}

function validateHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TEXT_LENGTH) {
    throw new LocalProviderImportError("invalid", `${label} must be a non-empty URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LocalProviderImportError("invalid", `${label} must be a valid URL.`);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new LocalProviderImportError("invalid", `${label} must be an http(s) URL without credentials, query, or fragment.`);
  }
  return trimmed;
}

function validateApiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_API_KEY_LENGTH) {
    throw new LocalProviderImportError("invalid", "API key must be a non-empty bounded string.");
  }
  try {
    validateHeaderValue("X-Provider-Import", trimmed);
  } catch {
    throw new LocalProviderImportError("invalid", "API key contains an invalid HTTP header value.");
  }
  return trimmed;
}

function validateEntryHeaders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS_PER_ENDPOINT) {
    throw new LocalProviderImportError("limit", "Too many custom headers.");
  }
  for (const [name, value] of entries) {
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new LocalProviderImportError("invalid", `Header ${name} cannot be imported.`);
    }
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw new LocalProviderImportError("invalid", `Header ${name} is invalid.`);
    }
  }
}

function toJokoApi(protocol: LocalProviderWireProtocol): NonNullable<PiManagedProvider["api"]> {
  return protocol === "openai-chat" ? "openai-completions" : protocol;
}

function normalizedBaseUrl(raw: string): string {
  try {
    return new URL(raw).toString().replace(/\/+$/u, "");
  } catch {
    return raw.trim().replace(/\/+$/u, "");
  }
}

function slugifyProviderId(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  return base || "provider";
}

function sanitizeEnvSegment(value: string): string {
  const cleaned = value.toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
  return cleaned.slice(0, 32) || "IMPORTED";
}

interface LocalImportDraftRecord {
  readonly importId: string;
  readonly source: LocalProviderSource;
  readonly ownerScope: string;
  readonly originalVersion: string;
  readonly reload: () => Promise<LocalSourceEntry | undefined>;
  entry: LocalSourceEntry;
  issue?: LocalProviderIssue;
  expiresAt: number;
  confirming: boolean;
  completed?: LocalProviderImportConfirmResult;
}

export interface LocalProviderImportConfirmDependencies {
  readonly assertCurrent?: () => void;
  readonly store: OperationalStore;
  readonly credentials: CredentialManager;
  readonly providers: ProviderCatalogManager;
  readonly refreshBackends?: (backendIds: ReadonlySet<string>) => Promise<void>;
}

export class LocalProviderImportManager {
  readonly #drafts = new Map<string, LocalImportDraftRecord>();
  readonly #now: () => number;
  readonly #contextProvider: () => LocalSourceContext;

  constructor(options: { readonly now?: () => number; readonly contextProvider?: () => LocalSourceContext } = {}) {
    this.#now = options.now ?? Date.now;
    this.#contextProvider = options.contextProvider ?? defaultLocalSourceContext;
  }

  #pruneExpired(): void {
    const now = this.#now();
    for (const [id, record] of this.#drafts) {
      if (!record.confirming && record.expiresAt <= now) this.#drafts.delete(id);
    }
  }

  #evaluateIssue(entry: LocalSourceEntry, providers?: ProviderCatalogManager): LocalProviderIssue | undefined {
    if (entry.issue) return entry.issue;
    if (entry.endpoints.length === 0) return "needsInput";
    for (const ep of entry.endpoints) {
      if (!ep.baseUrl || !ep.protocol || !hasCredential(ep)) return "needsInput";
      try {
        validateHttpUrl(ep.baseUrl, "baseUrl");
        if (ep.modelsUrl) {
          const mUrl = validateHttpUrl(ep.modelsUrl, "modelsUrl");
          if (new URL(mUrl).origin !== new URL(ep.baseUrl).origin) return "invalid";
        }
        if (ep.requestPath && !/^\/(?!\/)[^?#\s]*$/u.test(ep.requestPath)) return "invalid";
        if (ep.apiKey) validateApiKey(ep.apiKey);
        validateEntryHeaders(ep.headers);
      } catch {
        return "invalid";
      }
    }
    if (providers !== undefined && this.#matchesExistingProvider(entry, providers)) {
      return "duplicate";
    }
    return undefined;
  }

  #matchesExistingProvider(entry: LocalSourceEntry, providers: ProviderCatalogManager): boolean {
    const existing = providers.list();
    if (existing.length === 0 || entry.endpoints.length === 0) return false;
    return entry.endpoints.every((ep) => {
      if (!ep.protocol || !ep.baseUrl) return false;
      const targetApi = toJokoApi(ep.protocol);
      const targetUrl = normalizedBaseUrl(ep.baseUrl);
      const targetPath = ep.requestPath ?? "";
      return existing.some((descriptor) => {
        if (!descriptor.provider.baseUrl) return false;
        return (
          descriptor.provider.api === targetApi &&
          normalizedBaseUrl(descriptor.provider.baseUrl) === targetUrl &&
          (descriptor.requestPath ?? "") === targetPath &&
          descriptor.authenticationState === "authenticated"
        );
      });
    });
  }

  #projectItem(record: LocalImportDraftRecord): LocalProviderImportItemView {
    return {
      importId: record.importId,
      source: record.source,
      name: record.entry.name.slice(0, 60),
      ...(record.issue === undefined ? {} : { issue: record.issue }),
      ...(record.entry.disabled ? { disabled: true } : {}),
      endpoints: record.entry.endpoints.map((ep) => ({
        agent: ep.agent,
        ...(ep.protocol === undefined ? {} : { protocol: ep.protocol }),
        baseUrl: safePublicUrl(ep.baseUrl),
        hasCredential: hasCredential(ep),
        modelCount: ep.models.length,
        modelIds: ep.models.slice(0, 20).map((m) => m.id)
      }))
    };
  }

  #requireDraft(importId: string, ownerScope: string): LocalImportDraftRecord {
    this.#pruneExpired();
    const record = this.#drafts.get(importId);
    if (!record) throw new LocalProviderImportError("expired", "Local provider import expired or was cancelled.");
    if (record.ownerScope !== ownerScope) {
      throw new LocalProviderImportError("not_found", "Local provider import belongs to a different connection.");
    }
    return record;
  }

  async scan(
    ownerScope: string,
    providers?: ProviderCatalogManager,
    contextOverride?: LocalSourceContext,
    assertCurrent?: () => void
  ): Promise<LocalProviderImportScanView> {
    assertCurrent?.();
    this.#pruneExpired();
    const ctx = contextOverride ?? this.#contextProvider();
    const results = await Promise.all(LOCAL_SOURCE_IDS.map((source) => readLocalProviderSource(source, ctx)));
    assertCurrent?.();
    const items: LocalProviderImportItemView[] = [];
    const sources: { readonly source: LocalProviderSource; readonly issue?: LocalProviderIssue }[] = [];

    for (const result of results) {
      sources.push({
        source: result.source,
        ...(result.issue === undefined ? {} : { issue: result.issue })
      });
      for (const entry of result.entries) {
        if (this.#drafts.size >= MAX_DRAFTS) {
          throw new LocalProviderImportError("limit", "Too many pending local provider imports.");
        }
        const importId = randomUUID();
        const cloned = structuredClone(entry);
        const record: LocalImportDraftRecord = {
          importId,
          source: result.source,
          ownerScope,
          originalVersion: localEntryVersion(cloned),
          reload: async () => {
            const fresh = await readLocalProviderSource(result.source, ctx);
            if (fresh.issue) return undefined;
            return fresh.entries.find((candidate) => candidate.ref === entry.ref);
          },
          entry: cloned,
          issue: this.#evaluateIssue(cloned, providers),
          expiresAt: this.#now() + IMPORT_TTL_MS,
          confirming: false
        };
        this.#drafts.set(importId, record);
        items.push(this.#projectItem(record));
      }
    }

    return { items, sources };
  }

  edit(
    importId: string,
    input: LocalProviderImportEditInput,
    ownerScope: string,
    providers?: ProviderCatalogManager
  ): LocalProviderImportItemView {
    const record = this.#requireDraft(importId, ownerScope);
    if (record.confirming || record.completed !== undefined || record.entry.issue || record.issue === "changed") {
      throw new LocalProviderImportError("conflict", "Local provider import cannot be edited in its current state.");
    }
    const name = input.name.trim();
    if (!name || name.length > 60) {
      throw new LocalProviderImportError("invalid", "Provider name must be between 1 and 60 characters.");
    }
    if (!Array.isArray(input.endpoints) || input.endpoints.length !== record.entry.endpoints.length) {
      throw new LocalProviderImportError("invalid", "Edited endpoints must match the scanned endpoint count.");
    }

    const updatedEndpoints: LocalEndpoint[] = input.endpoints.map((raw, index) => {
      const prior = record.entry.endpoints[index]!;
      const baseUrl = validateHttpUrl(raw.baseUrl, "baseUrl");
      if (!PROTOCOLS.includes(raw.protocol)) {
        throw new LocalProviderImportError("invalid", "Unsupported wire protocol.");
      }
      let sameDestination = false;
      try {
        sameDestination =
          new URL(baseUrl).toString() === new URL(prior.baseUrl).toString() &&
          raw.protocol === prior.protocol;
      } catch {
        sameDestination = false;
      }

      const replacementKey =
        raw.apiKey === undefined
          ? undefined
          : raw.apiKey === ""
            ? ""
            : validateApiKey(raw.apiKey);

      const priorHeaders = prior.headers ?? {};
      const ordinaryHeaders = Object.fromEntries(
        Object.entries(priorHeaders).filter(([k]) => !AUTH_HEADER_RE.test(k))
      );
      const authHeaders = Object.entries(priorHeaders).filter(([k]) => AUTH_HEADER_RE.test(k));
      const singleAuthHeader =
        !prior.apiKey &&
        raw.protocol === prior.protocol &&
        authHeaders.length === 1 &&
        (authHeaders[0]![0].toLowerCase() !== "authorization" || /^Bearer\s+/iu.test(authHeaders[0]![1]))
          ? authHeaders[0]!
          : undefined;

      // Never carry a scanned secret or auth header to a different baseUrl/protocol
      let nextApiKey: string | undefined = sameDestination ? prior.apiKey : undefined;
      let nextHeaders: Record<string, string> | undefined = sameDestination ? prior.headers : undefined;

      if (replacementKey !== undefined) {
        if (singleAuthHeader && replacementKey) {
          const authName = singleAuthHeader[0];
          nextApiKey = undefined;
          nextHeaders = {
            ...(sameDestination ? ordinaryHeaders : {}),
            [authName]: authName.toLowerCase() === "authorization" ? `Bearer ${replacementKey}` : replacementKey
          };
        } else {
          nextApiKey = replacementKey || undefined;
          const preservedOrdinary = sameDestination && Object.keys(ordinaryHeaders).length > 0 ? ordinaryHeaders : undefined;
          nextHeaders = preservedOrdinary;
        }
      }

      return {
        agent: prior.agent,
        protocol: raw.protocol,
        baseUrl,
        ...(nextApiKey ? { apiKey: nextApiKey } : {}),
        ...(nextHeaders && Object.keys(nextHeaders).length > 0 ? { headers: nextHeaders } : {}),
        models: prior.models,
        ...(sameDestination && prior.requestPath ? { requestPath: prior.requestPath } : {}),
        ...(sameDestination && prior.modelsUrl ? { modelsUrl: prior.modelsUrl } : {})
      };
    });

    record.entry = { ...record.entry, name, endpoints: updatedEndpoints };
    record.issue = this.#evaluateIssue(record.entry, providers);
    return this.#projectItem(record);
  }

  async confirm(
    importId: string,
    ownerScope: string,
    deps: LocalProviderImportConfirmDependencies
  ): Promise<LocalProviderImportConfirmResult> {
    deps.assertCurrent?.();
    const record = this.#requireDraft(importId, ownerScope);
    if (record.confirming) {
      throw new LocalProviderImportError("conflict", "Local provider import confirmation is already running.");
    }
    if (record.completed !== undefined) return record.completed;
    if (record.issue && record.issue !== "duplicate") {
      throw new LocalProviderImportError(record.issue, `Local provider import cannot be confirmed (${record.issue}).`);
    }

    record.confirming = true;
    try {
      const fresh = await record.reload();
      deps.assertCurrent?.();
      if (record.expiresAt <= this.#now()) {
        this.#drafts.delete(importId);
        throw new LocalProviderImportError("expired", "Local provider import expired.");
      }
      if (!fresh || localEntryVersion(fresh) !== record.originalVersion) {
        record.issue = "changed";
        throw new LocalProviderImportError("changed", "The local provider configuration changed on disk; scan again.");
      }

      const providerId = this.#allocateProviderId(record.entry.name, deps.providers);
      const runtimes: ManagedProviderRuntimeInput[] = [];
      const usedBackendIds = new Set<string>();
      const committedCredentialIds: string[] = [];

      try {
        for (const ep of record.entry.endpoints) {
          if (!ep.protocol || !ep.baseUrl) {
            throw new LocalProviderImportError("needsInput", "Provider endpoint requires baseUrl and protocol.");
          }
          const api = toJokoApi(ep.protocol);
          const backendId = resolveBackendIdForEndpoint(deps.store, ep.agent, api, usedBackendIds);
          if (!backendId) {
            throw new LocalProviderImportError(
              "no_backend",
              `No registered backend supports ${ep.agent} with ${api}.`
            );
          }
          usedBackendIds.add(backendId);

          const credentialOrigin = new URL(ep.baseUrl).origin;
          const credentialBindings: Record<string, string> = {};
          const envPrefix = `JOKO_IMPORT_${sanitizeEnvSegment(providerId)}`;
          let apiKeyEnv: string | undefined;

          if (ep.apiKey) {
            apiKeyEnv = `${envPrefix}_API_KEY`;
            const refId = await sealImportedSecret(deps.credentials, {
              displayName: `${record.entry.name} API key`,
              kind: "api_key",
              providerId,
              secret: ep.apiKey
            });
            committedCredentialIds.push(refId);
            deps.assertCurrent?.();
            credentialBindings[apiKeyEnv] = refId;
          }

          let managedHeaders: Record<string, { readonly env: string }> | undefined;
          if (ep.headers && Object.keys(ep.headers).length > 0) {
            managedHeaders = {};
            let headerIdx = 0;
            for (const [headerName, headerValue] of Object.entries(ep.headers)) {
              headerIdx++;
              const envName = `${envPrefix}_HEADER_${headerIdx}`;
              const refId = await sealImportedSecret(deps.credentials, {
                displayName: `${record.entry.name} header ${headerName}`,
                kind: "header_secret",
                providerId,
                secret: headerValue
              });
              committedCredentialIds.push(refId);
              deps.assertCurrent?.();
              credentialBindings[envName] = refId;
              managedHeaders[headerName] = { env: envName };
            }
          }

          const fallback = DEFAULT_FALLBACK_MODEL_BY_WIRE[ep.protocol];
          const models: PiManagedModel[] =
            ep.models.length > 0
              ? ep.models.map((m) => ({
                  id: m.id,
                  name: m.name,
                  ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
                  ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
                  ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
                  ...(m.supportsImageInput !== undefined ? { input: m.supportsImageInput ? ["text", "image"] as const : ["text"] as const } : {})
                }))
              : [{ id: fallback.id, name: fallback.name }];

          const managedProvider: PiManagedProvider = {
            id: providerId,
            baseUrl: ep.baseUrl,
            api,
            ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
            keyless: false,
            authHeader: false,
            ...(managedHeaders !== undefined ? { headers: managedHeaders } : {}),
            models
          };

          runtimes.push({
            backendId,
            provider: managedProvider,
            credentialBindings,
            credentialOrigin,
            ...(ep.requestPath !== undefined ? { requestPath: ep.requestPath } : {}),
            ...(ep.modelsUrl !== undefined ? { modelsEndpoint: ep.modelsUrl } : {})
          });
        }

        await deps.providers.upsertConfiguration({
          providerId,
          displayName: record.entry.name.slice(0, 60),
          kind: "custom_endpoint",
          enabled: true,
          expectedVersion: 0n,
          runtimes
        }, {
          createOnly: true,
          // Recheck inside the serialized mutation, after any earlier catalog writer.
          stillActive: () => {
            deps.assertCurrent?.();
            if (record.expiresAt <= this.#now()) throw new LocalProviderImportError("expired", "Local provider import expired.");
            return true;
          }
        });
      } catch (error) {
        // Roll back any sealed credentials created during a failed confirm
        for (const refId of committedCredentialIds) {
          await deps.credentials.delete(refId).catch(() => undefined);
        }
        throw error;
      }

      if (deps.refreshBackends) {
        await deps.refreshBackends(usedBackendIds).catch(() => undefined);
      }

      record.completed = { importId, providerId, displayName: record.entry.name, backendIds: [...usedBackendIds] };
      // Scrub secrets from memory once committed
      record.entry = { ref: "", name: record.entry.name, endpoints: [] };
      return record.completed;
    } finally {
      record.confirming = false;
    }
  }

  cancel(importId: string, ownerScope?: string): boolean {
    const record = this.#drafts.get(importId);
    if (!record || record.confirming || record.completed !== undefined) return false;
    if (ownerScope !== undefined && record.ownerScope !== ownerScope) return false;
    return this.#drafts.delete(importId);
  }

  #allocateProviderId(name: string, providers: ProviderCatalogManager): string {
    const existing = new Set(providers.list().map((p) => p.provider.id));
    const base = `local-${slugifyProviderId(name)}`;
    if (!existing.has(base)) return base;
    for (let i = 0; i < 16; i++) {
      const candidate = `${base.slice(0, 31)}-${randomUUID().slice(0, 8)}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `local-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  }
}

async function sealImportedSecret(
  credentials: CredentialManager,
  input: {
    readonly displayName: string;
    readonly kind: "api_key" | "header_secret";
    readonly providerId: string;
    readonly secret: string;
  }
): Promise<string> {
  const ticket = credentials.createUploadTicket({
    kind: input.kind,
    providerId: input.providerId
  });
  credentials.upload(ticket.credentialUploadTicketId, input.secret);
  const committed = await credentials.commitUpload({
    credentialUploadTicketId: ticket.credentialUploadTicketId,
    displayName: input.displayName,
    kind: input.kind,
    providerId: input.providerId
  });
  return committed.credentialReferenceId;
}

function resolveBackendIdForEndpoint(
  store: OperationalStore,
  preferredAgent: LocalProviderAgent,
  api: NonNullable<PiManagedProvider["api"]>,
  alreadyUsed: ReadonlySet<string>
): string | undefined {
  const backends = store.listBackends().map((record) => record.descriptor);
  const supports = (backend: (typeof backends)[number]): boolean =>
    !alreadyUsed.has(backend.id) &&
    backend.capabilities.get("provider.managed_catalog")?.supported === true &&
    Boolean(backend.providerRuntimeSupport?.protocols.includes(api));

  const matchesAgent = (adapterKind: string, agent: LocalProviderAgent): boolean => {
    if (agent === "claude-code") return adapterKind === "claude-code" || adapterKind === "claude-agent-sdk-stdio";
    if (agent === "codex") return adapterKind === "codex";
    return adapterKind === "pi";
  };

  const exact = backends.find((b) => matchesAgent(b.adapterKind, preferredAgent) && supports(b));
  if (exact) return exact.id;
  // Fallback to any compatible registered backend (e.g. Pi handles all 4 wire protocols)
  const fallback = backends.find(supports);
  return fallback?.id;
}
