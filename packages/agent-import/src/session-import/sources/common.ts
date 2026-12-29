import { promises as fsp, statSync, type Dirent } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  hasJokoInjection,
  hasJokoToolCall,
  isJokoToolName,
  isPathInside,
  stripJokoInjection,
} from '../classify.js';
import {
  snapshotSqlite,
  withCachedSqliteSnapshot,
  withSqliteSnapshot,
} from '../sqliteSnapshot.js';
import {
  MAX_TOOL_RESULT_DISPLAY_BYTES,
  type NormalizedImage,
  type NormalizedMessage,
  type ParseContext,
  type ScanContext,
} from '../types.js';

export {
  hasJokoInjection,
  hasJokoToolCall,
  isJokoToolName,
  isPathInside,
  snapshotSqlite,
  stripJokoInjection,
  withCachedSqliteSnapshot,
  withSqliteSnapshot,
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function sqlText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

export function num(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** Discard blank metadata without rewriting a real POSIX directory or a quoted path. */
export function firstDirectory(...values: unknown[]): string {
  for (const value of values) {
    const candidate = str(value);
    if (candidate.trim()) return candidate;
  }
  return '';
}

export function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    const s = str(value).trim();
    if (s) return s;
  }
  return '';
}

export function toMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === 'bigint' && value > 0) return toMs(Number(value));
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return toMs(n);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

const SYSTEM_REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>\s*/g;
const TRUNCATED_REMINDER = /^<system-reminder(?:[\s>]|$)/i;
const IDE_OPENED_FILE_BLOCK = /<ide_opened_file>[\s\S]*?<\/ide_opened_file>\s*/g;
const USER_QUERY_WRAPPER = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/g;

export function stripCompleteIdeOpenedFileBlocks(text: string): string {
  return text.includes('<ide_opened_file>') ? text.replace(IDE_OPENED_FILE_BLOCK, '\n').trim() : text;
}

export function stripSystemReminders(text: string): string {
  return text.includes('<system-reminder') ? text.replace(SYSTEM_REMINDER_BLOCK, '').trim() : text;
}

export function cleanUserText(text: string): string {
  if (!text.includes('<') && !text.includes('[')) return text;
  const out = stripSystemReminders(stripJokoInjection(stripCompleteIdeOpenedFileBlocks(text)));
  return out.includes('<user_query>') ? out.replace(USER_QUERY_WRAPPER, '$1').trim() : out;
}

export function makeTitle(text: string, fallback: string): string {
  const cleaned = cleanUserText(text);
  if (TRUNCATED_REMINDER.test(cleaned)) return fallback;
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 120) || fallback;
}

export function isTimestampTitle(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:[-_ T:.]\d{2}){0,4}(?:\.\d+)?Z?$/.test(text.trim());
}

const INJECTED_CONTEXT_TAGS = new Set([
  'environment_context',
  'user_instructions',
  'turn_aborted',
  'subagent_notification',
  'heartbeat',
  'guardian_tool_descriptions',
  'node_repl_review_evidence',
  'recommended_plugins',
  'external_codex_apps_open_page',
  'system-reminder',
  'system',
  'local-command-caveat',
  'local-command-stdout',
  'local-command-stderr',
  'command-name',
  'command-message',
  'command-args',
  'task-notification',
]);

export function isInjectedContextText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^# AGENTS\.md instructions\b/.test(t)) return true;
  const m = t.match(/^<([a-z][a-z0-9_-]*)(?:\s[^>]*)?>/i);
  if (!m || !INJECTED_CONTEXT_TAGS.has(m[1]!.toLowerCase())) return false;
  return t.endsWith(`</${m[1]}>`);
}

export function capToolResultText(text: string, maxBytes = MAX_TOOL_RESULT_DISPLAY_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n…[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return text.slice(0, Math.max(0, maxBytes));
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return `${text.slice(0, lo)}${suffix}`;
}

export async function* wrapParsedMessages(
  messages: AsyncIterable<NormalizedMessage>,
  ctx?: ParseContext,
): AsyncGenerator<NormalizedMessage> {
  const maxBytes = ctx?.maxToolResultBytes ?? MAX_TOOL_RESULT_DISPLAY_BYTES;
  for await (const msg of messages) {
    if (ctx?.signal?.aborted) return;
    if (msg.role === 'tool_result' && typeof msg.content === 'string') {
      yield { ...msg, content: capToolResultText(msg.content, maxBytes) };
    } else {
      yield msg;
    }
  }
}

export async function walkFiles(
  root: string,
  match: (name: string, full: string) => boolean,
  opts: { maxDepth?: number; skipDir?: (name: string) => boolean } = {},
): Promise<Array<{ file: string; mtimeMs: number; size: number }>> {
  const out: Array<{ file: string; mtimeMs: number; size: number }> = [];
  const maxDepth = opts.maxDepth ?? 6;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (opts.skipDir?.(entry.name)) continue;
        await visit(full, depth + 1);
      } else if (entry.isFile() && match(entry.name, full)) {
        const stat = await fsp.stat(full).catch(() => null);
        if (stat) out.push({ file: full, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  };
  await visit(root, 0);
  return out;
}

export async function dirExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isDirectory();
}

export function dirExistsSync(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function fileExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isFile();
}

export function blocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (
      isRecord(block)
      && typeof block.text === 'string'
      && (!block.type || ['text', 'input_text', 'output_text'].includes(str(block.type)))
    ) {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n');
}

export function parseDataUrl(raw: string): { mimeType: string; base64Data: string } | null {
  const v = raw.trim();
  const comma = v.indexOf(',');
  if (!v.startsWith('data:') || comma < 0) return null;
  const parts = v.slice(5, comma).split(';').map((p) => p.trim().toLowerCase());
  if (!parts.includes('base64') || !parts[0]?.startsWith('image/')) return null;
  return { mimeType: parts[0], base64Data: v.slice(comma + 1) };
}

export const MIME_BY_IMAGE_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export function fileUriToPath(raw: string): string | null {
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('file://')) {
    return path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed : null;
  }
  const winTwoSlash = /^file:\/\/([A-Za-z]:[\\/][\s\S]*)$/.exec(trimmed);
  if (winTwoSlash?.[1]) {
    try {
      return path.normalize(decodeURIComponent(winTwoSlash[1]));
    } catch {
      return path.normalize(winTwoSlash[1]);
    }
  }
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

export function imageFromUrlOrPath(raw: string, explicitMime = ''): NormalizedImage | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const data = parseDataUrl(trimmed);
  if (data) return data;
  const filePath = fileUriToPath(trimmed);
  if (!filePath) return null;
  const mimeType = explicitMime || MIME_BY_IMAGE_EXT[path.extname(filePath).toLowerCase()] || '';
  if (!mimeType.startsWith('image/')) return null;
  return { mimeType, filePath };
}

export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  const t = value.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return value;
  try {
    return JSON.parse(t);
  } catch {
    return value;
  }
}

export function stringifyOutput(value: unknown): string {
  let out = '';
  if (typeof value === 'string') out = value;
  else if (value == null) out = '';
  else if (isRecord(value) && typeof value.content === 'string') out = value.content;
  else if (isRecord(value) && typeof value.output === 'string') out = value.output;
  else {
    const text = blocksText(value);
    if (text) out = text;
    else {
      try {
        out = JSON.stringify(value);
      } catch {
        out = String(value);
      }
    }
  }
  return capToolResultText(out);
}

export function decodeDashedPath(
  name: string,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const tokens = name.replace(/^-+/, '').split('-').filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  const leading = platform === 'win32' && /^[A-Za-z]$/.test(tokens[0]!) ? `${tokens.shift()}:` : '';
  if (tokens.length === 0) return null;
  let best: string | null = null;
  let budget = 4000;
  const walk = (i: number, current: string, segment: string): void => {
    if (best || budget-- <= 0) return;
    if (i === tokens.length) {
      const full = `${current}/${segment}`;
      if (exists(full)) best = full;
      return;
    }
    const token = tokens[i]!;
    walk(i + 1, current, `${segment}-${token}`);
    const closed = `${current}/${segment}`;
    if (exists(closed)) walk(i + 1, closed, token);
  };
  walk(1, leading, tokens[0]!);
  if (!best) return null;
  return platform === 'win32' ? path.win32.normalize(best) : best;
}

export function expandSessionHome(raw: string, homeDir: string, platform = process.platform): string {
  if (raw === '~' || raw.startsWith('~/') || platform === 'win32' && raw.startsWith('~\\')) {
    return homeDir + raw.slice(1);
  }
  return raw;
}

export function envDir(name: string, homeDir: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  return path.resolve(expandSessionHome(raw, homeDir, platform));
}

export function isJokoManagedRoot(candidateDir: string, ctx: ScanContext): boolean {
  const platform = ctx.platform ?? process.platform;
  const resolved = path.resolve(candidateDir);
  const slash = resolved.replace(/\\/g, '/').toLowerCase();
  if (slash.includes('/backend-runtime/') || slash.includes('/runtime-profiles/') || slash.includes('/plugin-engine-accounts/')) {
    return true;
  }
  const jokoRoots = [
    ...(ctx.jokoPaths?.dataDirectories ?? []),
    ...(ctx.jokoPaths?.managedRuntimeHomes ?? []),
  ];
  return jokoRoots.some((root) => !!root && isPathInside(resolved, path.resolve(root), platform));
}

export function editorGlobalStorageDirs(
  homeDir: string,
  productNames: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const bases: string[] = [];
  if (platform === 'darwin') {
    bases.push(path.join(homeDir, 'Library', 'Application Support'));
  } else if (platform === 'win32') {
    const appData = envDir('APPDATA', homeDir, env) ?? path.join(homeDir, 'AppData', 'Roaming');
    bases.push(appData);
  } else {
    bases.push(envDir('XDG_CONFIG_HOME', homeDir, env) ?? path.join(homeDir, '.config'));
  }
  const dirs: string[] = [];
  for (const base of bases) {
    for (const product of productNames) {
      dirs.push(path.join(base, product, 'User', 'globalStorage'));
    }
  }
  return dirs;
}

export function editorWorkspaceStorageDirs(
  homeDir: string,
  productNames: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return editorGlobalStorageDirs(homeDir, productNames, env, platform).map((d) => path.join(path.dirname(d), 'workspaceStorage'));
}

export function anthropicBlocks(
  role: 'user' | 'assistant',
  content: unknown,
  key: string,
  createdAt: number,
): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  let part = 0;
  if (typeof content === 'string') {
    const text = role === 'user' ? cleanUserText(content) : content;
    if (text.trim() && !(role === 'user' && isInjectedContextText(text))) {
      out.push({ key: `${key}-${part++}`, role, content: text, createdAt });
    }
    return out;
  }
  if (!Array.isArray(content)) return out;
  const texts: string[] = [];
  const images: NormalizedImage[] = [];
  const flushText = () => {
    const joined = texts.join('\n\n');
    const text = (role === 'user' ? cleanUserText(joined) : joined).trim();
    texts.length = 0;
    if (!text && images.length === 0) return;
    if (role === 'user' && isInjectedContextText(text) && images.length === 0) return;
    out.push({
      key: `${key}-${part++}`,
      role,
      content: text,
      ...(role === 'user' && images.length ? { images: images.splice(0) } : {}),
      createdAt,
    });
  };
  for (const block of content) {
    if (typeof block === 'string') {
      texts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = str(block.type);
    if ((type === 'text' || type === 'input_text' || type === 'output_text') && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (type === 'image' && role === 'user') {
      const source = isRecord(block.source) ? block.source : block;
      const mimeType = firstNonEmpty(source.media_type, source.mediaType, source.mime_type, source.mimeType);
      const data = str(source.data);
      if (data && mimeType) {
        images.push({ mimeType, base64Data: data });
      } else {
        const uri = firstNonEmpty(source.path, source.file_path, source.url, source.uri);
        const img = uri ? imageFromUrlOrPath(uri, mimeType) : null;
        if (img) images.push(img);
      }
    } else if (type === 'thinking' || type === 'reasoning') {
      flushText();
      const text = firstNonEmpty(block.thinking, block.text);
      if (text) {
        out.push({
          key: `${key}-${part++}`,
          role: 'thinking',
          content: { text, durationMs: 0, isRedacted: false },
          createdAt,
        });
      }
    } else if (type === 'redacted_thinking') {
      flushText();
      out.push({
        key: `${key}-${part++}`,
        role: 'thinking',
        content: { text: '', durationMs: 0, isRedacted: true },
        createdAt,
      });
    } else if (type === 'tool_use' && role === 'assistant') {
      flushText();
      const toolUseId = str(block.id) || `${key}-${part}`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(block.name) || 'tool', input: parseMaybeJson(block.input ?? block.arguments) },
        toolUseId,
        createdAt,
      });
    } else if (type === 'tool_result') {
      flushText();
      const toolUseId = firstNonEmpty(block.tool_use_id, block.toolUseId, block.id);
      const text = stringifyOutput(block.content ?? block.output);
      if (toolUseId) out.push({ key: `${key}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt });
    }
  }
  flushText();
  return out;
}

export function genaiParts(
  role: 'user' | 'assistant',
  parts: unknown,
  key: string,
  createdAt: number,
): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const clean = (text: string) => (role === 'user' ? cleanUserText(text) : text);
  if (typeof parts === 'string') {
    const text = clean(parts);
    return text.trim() ? [{ key: `${key}-0`, role, content: text, createdAt }] : out;
  }
  const list = Array.isArray(parts) ? parts : isRecord(parts) ? [parts] : [];
  let part = 0;
  const texts: string[] = [];
  const images: NormalizedImage[] = [];
  const flushText = () => {
    const text = clean(texts.join('')).trim();
    texts.length = 0;
    if (!text && images.length === 0) return;
    if (role === 'user' && isInjectedContextText(text) && images.length === 0) return;
    out.push({
      key: `${key}-${part++}`,
      role,
      content: text,
      ...(role === 'user' && images.length ? { images: images.splice(0) } : {}),
      createdAt,
    });
  };
  for (const p of list) {
    if (typeof p === 'string') {
      texts.push(p);
      continue;
    }
    if (!isRecord(p)) continue;
    if (typeof p.text === 'string' && p.thought === true) {
      flushText();
      if (p.text.trim()) {
        out.push({
          key: `${key}-${part++}`,
          role: 'thinking',
          content: { text: p.text, durationMs: 0, isRedacted: false },
          createdAt,
        });
      }
    } else if (typeof p.text === 'string') {
      texts.push(p.text);
    } else if (isRecord(p.inlineData) && role === 'user') {
      const mimeType = str(p.inlineData.mimeType);
      const data = str(p.inlineData.data);
      if (mimeType.startsWith('image/') && data) images.push({ mimeType, base64Data: data });
    } else if (isRecord(p.fileData) && role === 'user') {
      const img = imageFromUrlOrPath(firstNonEmpty(p.fileData.fileUri, p.fileData.uri), str(p.fileData.mimeType));
      if (img) images.push(img);
    } else if (isRecord(p.functionCall)) {
      flushText();
      const toolUseId = str(p.functionCall.id) || `${key}-${part}`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(p.functionCall.name) || 'tool', input: p.functionCall.args ?? null },
        toolUseId,
        createdAt,
      });
    } else if (isRecord(p.functionResponse)) {
      flushText();
      const toolUseId = str(p.functionResponse.id);
      const response = p.functionResponse.response;
      const text = isRecord(response) && 'output' in response
        ? stringifyOutput(response.output)
        : isRecord(response) && 'error' in response
          ? stringifyOutput(response.error)
          : stringifyOutput(response);
      if (toolUseId) out.push({ key: `${key}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt });
    }
  }
  flushText();
  return out;
}
