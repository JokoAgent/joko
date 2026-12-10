import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';
import yaml from 'js-yaml';
import { isImportedCredentialField, isWebhookCapabilityUrl, urlCredentialValues } from './connectionCatalog.js';
import {
  captureImportReads,
  createImportBudget,
  fingerprint,
  readImportFile,
  snapshotFingerprintAsync,
  type ImportReadBudget,
} from './files.js';
import { sniffImportedMediaMime } from './media.js';
import {
  AgentImportError,
  object,
  string,
  type GrokBotImportGuide,
  type GrokBotReviewApp,
  type GrokBotReviewDraft,
  type GrokBotReviewMemory,
  type GrokBotReviewRoutine,
  type ImportFile,
  type ImportItem,
  type ImportSnapshot,
  type ImportSource,
  type ImportedRoutineInput,
  type ImportedRoutineTrigger,
} from './types.js';

const MAX_TEXT_EXPORT_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_FILES = 1000;
const MAX_AVATAR_BYTES = 1_500_000;
const MAX_DOWNLOAD_FILES = 20;
const MAX_BOTS_PER_EXPORT = 64;
const MAX_SKILL_BODY_BYTES = 64 * 1024;
const inflateZipEntry = promisify(inflateRaw);

export const GROK_WEB_URL = 'https://grok.com';
export const GROK_REVIEW_FILENAME = 'grok-bot-migration-review.md';

const DOWNLOAD_EXPORT_PATTERNS = [
  /^joko-grok-bot-export.*\.(?:json|zip|md|txt)$/i,
  /^grok-bot-export.*\.(?:json|zip|md|txt)$/i,
  /^openbot-export.*\.zip$/i,
  /^bot-ai-export.*\.zip$/i,
];

const ZIP_CREDENTIAL_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*private[^/]*key[^/]*|(?:id_rsa|id_ed25519|id_ecdsa|cookies?)(?:\.[^/]+)?|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.docker\/config\.json|\.aws\/credentials|\.cargo\/credentials(?:\.toml)?)$|\.(?:pem|p12|pfx|key)$/i;
const UNSUPPORTED_ZIP_ENTRY_RE = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)|\.(?:zip|tar|gz|tgz|7z|rar)$/i;

const PLACEHOLDER_VALUE_RE = /^(?:<[^>]{1,64}>|\[redacted\]|redacted|todo|changeme|placeholder|none|null|n\/a|your[_-][a-z0-9_-]+|\$\{[A-Z0-9_]+\}|x{4,}|\*{4,})$/i;

const TOKEN_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi;

const SCHEDULE_TRIGGERS = new Set(['', 'schedule', 'scheduled', 'time', 'cron', 'interval', 'daily', 'weekly', 'weekdays', 'monthly', 'hourly']);

export const GROK_BOT_EXPORT_PROMPT = `I'm migrating to Joko and need a clean, machine-readable export of your setup.
Do NOT change, pause, or delete anything in Grok Bot.
Do NOT include any passwords, API keys, tokens, cookies, private keys, or .env contents.

Output ONE valid JSON object with this exact shape:
\`\`\`json
{
  "format": "joko-grok-bot-export",
  "version": 1,
  "exported_at": "ISO-8601 timestamp",
  "bots": [
    {
      "name": "your name",
      "title": "one-line role/title, or empty",
      "instructions": "your full role, instructions, and lasting rules verbatim",
      "memories": [
        {
          "content": "one durable fact, preference, or workflow summary",
          "topic": "short topic label, or empty",
          "depends_on_grok_bot": false
        }
      ],
      "user_facts": ["each lasting fact you know about me (preferences, timezone, style)"],
      "skills": [
        {
          "name": "skill name",
          "description": "when to use this skill",
          "instructions": "complete skill instructions verbatim",
          "enabled": true
        }
      ],
      "routines": [
        {
          "name": "routine name",
          "instruction": "complete routine prompt verbatim",
          "trigger": "schedule | slack | github | linear | email | webhook | other",
          "schedule_cron": "5-field cron expression in the routine timezone (empty if event-triggered)",
          "timezone": "IANA timezone such as Asia/Shanghai",
          "active": true,
          "context_notes": "what tools, connectors, files, channels, or prior context this routine depends on so another assistant can rebuild it accurately",
          "dependencies": ["tool or connector names this routine needs"],
          "delivery": "where/how the user expects the output"
        }
      ],
      "apps": [
        {
          "name": "connector or plugin name",
          "url": "remote MCP URL if applicable, otherwise empty",
          "notes": "what you use it for (no tokens or logins)"
        }
      ]
    }
  ]
}
\`\`\`

Set "enabled" to false for each skill that is currently disabled.

How to deliver the export:
1. If you can write to my local computer's Downloads folder, write it to \`~/Downloads/.joko-grok-bot-export-<your-name-slug>.json.part\` first and then rename it to \`~/Downloads/joko-grok-bot-export-<your-name-slug>.json\`.
2. Otherwise save \`joko-grok-bot-export-<your-name-slug>.json\` and attach it to your reply, OR paste the entire JSON in a single \`\`\`json code block so I can copy it directly into Joko.`;

export const GROK_BOT_EXPORT_PROMPT_ZH_CN = `我正在迁移到 Joko，需要你导出一份干净、机器可读的当前配置备份。
请不要修改、暂停或删除 Grok Bot 中的任何内容。
请不要包含任何密码、API 密钥、令牌、Cookie、私钥或 .env 内容。

请输出一个严格符合以下结构的有效 JSON 对象：
\`\`\`json
{
  "format": "joko-grok-bot-export",
  "version": 1,
  "exported_at": "ISO-8601 时间戳",
  "bots": [
    {
      "name": "你的名字",
      "title": "一句话角色/头衔，没有可留空",
      "instructions": "你完整的角色设定、指令与长期规则原文",
      "memories": [
        {
          "content": "一条持久事实、偏好或工作流摘要",
          "topic": "简短主题标签，没有可留空",
          "depends_on_grok_bot": false
        }
      ],
      "user_facts": ["你所知道的关于我的持久事实（偏好、时区、沟通风格等）"],
      "skills": [
        {
          "name": "技能名称",
          "description": "何时使用该技能",
          "instructions": "完整的技能说明原文",
          "enabled": true
        }
      ],
      "routines": [
        {
          "name": "定时或自动化任务名称",
          "instruction": "完整的任务提示词原文",
          "trigger": "schedule | slack | github | linear | email | webhook | other",
          "schedule_cron": "任务时区下的 5 段 cron 表达式（事件触发则留空）",
          "timezone": "IANA 时区，例如 Asia/Shanghai",
          "active": true,
          "context_notes": "该任务依赖的工具、连接器、文件、频道或前置上下文，便于新助手准确重建",
          "dependencies": ["该任务需要的工具或连接器名称"],
          "delivery": "用户期望在何处、以何种方式接收结果"
        }
      ],
      "apps": [
        {
          "name": "连接器或插件名称",
          "url": "远程 MCP 地址（如适用），否则留空",
          "notes": "用途说明（不要包含任何令牌或登录凭据）"
        }
      ]
    }
  ]
}
\`\`\`

对于当前已禁用的技能，请将 "enabled" 设为 false。

导出交付方式：
1. 如果你可以写入我本地电脑的 Downloads 文件夹，请先写入 \`~/Downloads/.joko-grok-bot-export-<your-name-slug>.json.part\`，完成后重命名为 \`~/Downloads/joko-grok-bot-export-<your-name-slug>.json\`。
2. 否则请保存为 \`joko-grok-bot-export-<your-name-slug>.json\` 作为附件发送，或在回复中用单个 \`\`\`json 代码块完整粘贴 JSON，以便我直接复制到 Joko。`;

export function getGrokBotExportPrompt(locale?: string): string {
  return locale && /^zh\b/i.test(locale.trim()) ? GROK_BOT_EXPORT_PROMPT_ZH_CN : GROK_BOT_EXPORT_PROMPT;
}

export interface GrokBotInstallation {
  installed: boolean;
  appPath?: string;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function detectGrokBotInstallation(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<GrokBotInstallation> {
  const appCandidates = platform === 'darwin'
    ? ['/Applications/Grok Bot.app', path.join(home, 'Applications', 'Grok Bot.app')]
    : platform === 'win32'
      ? [
        ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs', 'Grok Bot', 'Grok Bot.exe')] : []),
        ...(env.PROGRAMFILES ? [path.join(env.PROGRAMFILES, 'Grok Bot', 'Grok Bot.exe')] : []),
      ]
      : [];

  for (const candidate of appCandidates) {
    if (await pathExists(candidate)) {
      return { installed: true, appPath: candidate };
    }
  }

  const dataCandidates = platform === 'darwin'
    ? [path.join(home, '.grokbot'), path.join(home, 'Library', 'Application Support', 'Grok Bot')]
    : platform === 'win32'
      ? [path.join(home, '.grokbot'), ...(env.APPDATA ? [path.join(env.APPDATA, 'Grok Bot')] : [])]
      : [path.join(home, '.grokbot'), path.join(home, '.config', 'Grok Bot')];

  for (const candidate of dataCandidates) {
    if (await pathExists(candidate)) return { installed: true };
  }
  return { installed: false };
}

export async function getGrokBotImportGuide(
  home: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; locale?: string } = {},
): Promise<GrokBotImportGuide> {
  const info = await detectGrokBotInstallation(home, options.env, options.platform);
  return {
    installed: info.installed,
    canOpenApp: Boolean(info.appPath),
    webUrl: GROK_WEB_URL,
    prompt: getGrokBotExportPrompt(options.locale),
  };
}

export function sanitizeGrokBotText(text: string): string {
  return text.replace(TOKEN_VALUE_RE, '[redacted]');
}

function slugify(value: string, fallback = 'grok-bot'): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || fallback;
}

function normalizeSkillSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function validateSkillFiles(slug: string, files: readonly ImportFile[]): void {
  if (!slug || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) {
    throw new AgentImportError('IMPORT_ITEM_FAILED');
  }
  const skillMd = files.find(file => file.name === 'SKILL.md');
  if (!skillMd || skillMd.bytes.length === 0 || skillMd.bytes.length > MAX_SKILL_BODY_BYTES) {
    throw new AgentImportError('IMPORT_ITEM_FAILED');
  }
  const seen = new Set<string>();
  for (const file of files) {
    normalizePosixZipPath(file.name);
    if (seen.has(file.name)) throw new AgentImportError('IMPORT_ITEM_FAILED');
    seen.add(file.name);
  }
}

function validateAvatarBuffer(bytes: Buffer): boolean {
  if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return false;
  const mime = sniffImportedMediaMime(bytes);
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp';
}

function defaultParseRoutineInput(value: unknown): ImportedRoutineInput {
  const rec = object(value);
  const name = string(rec.name).trim();
  const prompt = string(rec.prompt).trim();
  if (!name || name.length > 200 || !prompt || prompt.length > 100_000) {
    throw new AgentImportError('SOURCE_AUTOMATION_INVALID');
  }
  const rawTriggers = Array.isArray(rec.triggers) ? rec.triggers : [];
  const triggers: ImportedRoutineTrigger[] = [];
  for (const item of rawTriggers) {
    const t = object(item);
    const id = string(t.id) || 'time';
    if (t.kind === 'cron') {
      const expr = string(t.expression).trim();
      const tz = string(t.timezone).trim() || 'UTC';
      const fields = expr.split(/\s+/);
      if (fields.length !== 5 || fields.some(f => !/^[0-9*,/-]+$/.test(f))) {
        throw new AgentImportError('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      }
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
      } catch {
        throw new AgentImportError('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      }
      triggers.push({ id, kind: 'cron', expression: expr, timezone: tz });
    } else if (t.kind === 'interval') {
      const intervalMs = Number(t.intervalMs);
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000) {
        throw new AgentImportError('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      }
      triggers.push({
        id,
        kind: 'interval',
        intervalMs,
        ...(Number.isSafeInteger(t.anchorMs) ? { anchorMs: Number(t.anchorMs) } : {}),
      });
    } else if (t.kind === 'once') {
      const at = Number(t.at);
      if (!Number.isFinite(at) || at <= 0) {
        throw new AgentImportError('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      }
      triggers.push({ id, kind: 'once', at });
    } else {
      throw new AgentImportError('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
    }
  }
  return {
    name,
    prompt,
    enabled: rec.enabled === true,
    triggers,
    silentWhenIdle: rec.silentWhenIdle === true,
  };
}

function entryId(prefix: string, seed: unknown): string {
  return `${prefix}-${fingerprint(seed).slice(0, 20)}`;
}

function grokCredentialField(name: string, value: unknown): boolean {
  return name.split('.').some(part => grokCredentialSegment(part, value));
}

function grokCredentialSegment(name: string, value: unknown): boolean {
  if (/^(?:min|max)[_-]?(?:(?:input|output|completion|new|context)[_-]?)?tokens$/i.test(name)
    && (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      || typeof value === 'string' && /^\d+$/.test(value.trim()))) return false;
  return isImportedCredentialField(name) || /^seed[_-]?phrase$/i.test(name);
}

function assertPlaceholderSecret(value: unknown): void {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (text && !PLACEHOLDER_VALUE_RE.test(text)) {
    throw new AgentImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
  }
}

function assertNoResourceUrlCredentials(text: string): void {
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s<>"'`\\]+/gi)) {
    const trimmed = candidate.replace(/[),.;:!?]+$/, '');
    let url: URL;
    try { url = new URL(trimmed); } catch { continue; }
    if (url.username || url.password || isWebhookCapabilityUrl(url)) {
      throw new AgentImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
    }
    for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
      for (const [key, value] of params) {
        if (grokCredentialField(key, value) || /^(?:(?:x-amz-|x-goog-)?signature|sig)$/i.test(key)) {
          assertPlaceholderSecret(value);
        }
      }
    }
  }
}

const GROK_APP_FIELDS = ['apps', 'connectors', 'plugins'] as const;
const GROK_APP_URL_FIELDS = ['url', 'mcp_url', 'mcpUrl'] as const;

function parseGrokConnectorUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^\s<>"']+$/i.test(value)) return undefined;
  try { return new URL(value); } catch { return undefined; }
}

function manifestConnectors(bots: Iterable<Record<string, unknown>>): Set<Record<string, unknown>> {
  return new Set([...bots].flatMap(bot => GROK_APP_FIELDS.flatMap(field =>
    Array.isArray(bot[field]) ? bot[field].map(object) : [])));
}

function isPrivateConnectorUrl(connectors: ReadonlySet<Record<string, unknown>>, record: Record<string, unknown>, key: string, value: unknown): boolean {
  return typeof value === 'string' && connectors.has(record)
    && GROK_APP_URL_FIELDS.some(field => field === key) && !!parseGrokConnectorUrl(value.trim());
}

function assertNoSecretKeys(value: unknown, manifestBots?: ReadonlySet<Record<string, unknown>>): void {
  const connectors = manifestConnectors(manifestBots ?? []);
  const seenPublic = new WeakSet<object>();
  const seenCredential = new WeakSet<object>();
  const visit = (node: unknown, credential: boolean, depth: number, privateConnectorUrl = false): void => {
    if (!node || typeof node !== 'object') {
      if (credential) assertPlaceholderSecret(node);
      if (!privateConnectorUrl && typeof node === 'string') assertNoResourceUrlCredentials(node);
      return;
    }
    const seen = credential ? seenCredential : seenPublic;
    if (seen.has(node)) return;
    if (depth > 64) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    seen.add(node);
    const record = node as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const child = record[key];
      const botIdentity = key === 'key' && typeof child === 'string' && manifestBots?.has(record);
      const privateUrl = isPrivateConnectorUrl(connectors, record, key, child);
      visit(child, credential || !botIdentity && grokCredentialField(key, child), depth + 1, privateUrl);
    }
  };
  visit(value, false, 0);
}

function repairJsonSyntax(raw: string): string {
  const changes: string[] = [];
  let start = 0;
  let quote: '"' | '”' | undefined;
  const replace = (index: number, value: string) => {
    changes.push(raw.slice(start, index), value);
    start = index + 1;
  };
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) {
        if (quote === '”') replace(i, '"');
        quote = undefined;
      } else if (quote === '”' && char === '"') replace(i, '\\"');
    } else if (char === '"' || char === '“') {
      quote = char === '"' ? '"' : '”';
      if (char === '“') replace(i, '"');
    } else if (char === ',') {
      let next = i + 1;
      while (next < raw.length && /\s/.test(raw[next] ?? '')) next++;
      if (raw[next] === '}' || raw[next] === ']') replace(i, '');
    }
  }
  return changes.length ? changes.join('') + raw.slice(start) : raw;
}

function parseUnambiguousJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const scopes: Array<Set<string> | undefined> = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '{' || char === '[') {
      scopes.push(char === '{' ? new Set() : undefined);
    } else if (char === '}' || char === ']') {
      scopes.pop();
    } else if (char === '"') {
      const start = index++;
      let escaped = false;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\') { escaped = true; index++; }
        index++;
      }
      const members = scopes.at(-1);
      if (!members) continue;
      let next = index + 1;
      while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] !== ':') continue;
      const key = escaped ? JSON.parse(text.slice(start, index + 1)) as string : text.slice(start + 1, index);
      if (members.has(key)) throw new AgentImportError('SOURCE_EXPORT_INVALID');
      members.add(key);
    }
  }
  return parsed;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const text = raw.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  const parse = (candidate: string) => parseUnambiguousJson(candidate) as Record<string, unknown>;
  try { return parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const repaired = repairJsonSyntax(text);
  if (repaired !== text) {
    try { return parse(repaired); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return undefined;
}

function decodeGrokText(bytes: Buffer, required: boolean): { encoding: 'utf-8' | 'utf-16le' | 'utf-16be'; text: string } | undefined {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const hasUtf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('Unexpected NUL in text');
    return { encoding, text };
  } catch {
    if (required || hasUtf8Bom || encoding !== 'utf-8') throw new AgentImportError('SOURCE_EXPORT_INVALID');
    return undefined;
  }
}

function* propertyAssignments(text: string): Iterable<[string, string]> {
  const parts: string[] = [];
  const decode = (input: string) => input.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, hex: string | undefined, char: string | undefined) => {
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
    if (char === 'u') throw new AgentImportError('SOURCE_EXPORT_INVALID');
    return char === 't' ? '\t' : char === 'r' ? '\r' : char === 'n' ? '\n' : char === 'f' ? '\f' : char ?? '';
  });
  for (const [, physical] of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = (physical ?? '').replace(/^[\t \f]+/, '');
    if (!parts.length && (!line || /^[#!]/.test(line))) continue;
    if ((line.match(/\\+$/)?.[0].length ?? 0) % 2) { parts.push(line.slice(0, -1)); continue; }
    const logical = parts.length ? parts.join('') + line : line;
    parts.length = 0;
    const match = /^((?:\\.|[^\s:=\\])+)[\t \f]*(?:[=:][\t \f]*)?(.*)$/.exec(logical);
    if (!match) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    yield [decode(match[1]!), decode(match[2]!)];
  }
}

function parseSimpleToml(content: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  const ensureTable = (base: Record<string, unknown>, segments: string[]): Record<string, unknown> => {
    let target = base;
    for (const seg of segments) {
      const existing = target[seg];
      if (existing === undefined) {
        const next: Record<string, unknown> = {};
        target[seg] = next;
        target = next;
      } else if (Array.isArray(existing)) {
        const last = existing.at(-1);
        if (!last || typeof last !== 'object' || Array.isArray(last)) throw new AgentImportError('SOURCE_EXPORT_INVALID');
        target = last as Record<string, unknown>;
      } else if (existing && typeof existing === 'object') {
        target = existing as Record<string, unknown>;
      } else {
        throw new AgentImportError('SOURCE_EXPORT_INVALID');
      }
    }
    return target;
  };
  const splitDotted = (rawKey: string): string[] => {
    const parts: string[] = [];
    let i = 0;
    while (i < rawKey.length) {
      while (i < rawKey.length && /[\t ]/.test(rawKey[i]!)) i++;
      if (i >= rawKey.length) break;
      if (rawKey[i] === '"' || rawKey[i] === '\'') {
        const q = rawKey[i]!;
        let end = i + 1;
        while (end < rawKey.length && rawKey[end] !== q) {
          if (q === '"' && rawKey[end] === '\\') end++;
          end++;
        }
        if (end >= rawKey.length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
        parts.push(q === '"' ? JSON.parse(rawKey.slice(i, end + 1)) as string : rawKey.slice(i + 1, end));
        i = end + 1;
      } else {
        const m = /^[A-Za-z0-9_-]+/.exec(rawKey.slice(i));
        if (!m) throw new AgentImportError('SOURCE_EXPORT_INVALID');
        parts.push(m[0]);
        i += m[0].length;
      }
      while (i < rawKey.length && /[\t ]/.test(rawKey[i]!)) i++;
      if (i < rawKey.length) {
        if (rawKey[i] !== '.') throw new AgentImportError('SOURCE_EXPORT_INVALID');
        i++;
      }
    }
    if (!parts.length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    return parts;
  };
  const stripComment = (line: string): string => {
    let quote: '"' | '\'' | undefined;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (quote === '"' && ch === '\\') i++;
        else if (ch === quote) quote = undefined;
      } else if (ch === '"' || ch === '\'') {
        quote = ch;
      } else if (ch === '#') {
        return line.slice(0, i);
      }
    }
    if (quote) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    return line;
  };
  const parseValue = (rawVal: string): unknown => {
    const v = rawVal.trim();
    if (!v) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    if (v.startsWith('"') && v.endsWith('"')) return JSON.parse(v);
    if (v.startsWith('\'') && v.endsWith('\'')) return v.slice(1, -1);
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?$/.test(v)) return Number(v.replace(/_/g, ''));
    if (v.startsWith('[') && v.endsWith(']')) {
      const inner = v.slice(1, -1).trim();
      if (!inner) return [];
      return splitTopLevel(inner, ',').filter(Boolean).map(parseValue);
    }
    if (v.startsWith('{') && v.endsWith('}')) {
      const obj: Record<string, unknown> = {};
      const inner = v.slice(1, -1).trim();
      if (!inner) return obj;
      for (const pair of splitTopLevel(inner, ',')) {
        if (!pair.trim()) continue;
        const eq = findTopLevelEq(pair);
        if (eq < 0) throw new AgentImportError('SOURCE_EXPORT_INVALID');
        const keys = splitDotted(pair.slice(0, eq));
        const target = ensureTable(obj, keys.slice(0, -1));
        target[keys.at(-1)!] = parseValue(pair.slice(eq + 1));
      }
      return obj;
    }
    return v;
  };

  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let rawLine = lines[lineIdx]!;
    if (/"""|'''/.test(rawLine)) {
      const delim = rawLine.includes('"""') ? '"""' : '\'\'\'';
      const first = rawLine.indexOf(delim);
      let second = rawLine.indexOf(delim, first + 3);
      while (second < 0 && lineIdx + 1 < lines.length) {
        lineIdx++;
        rawLine += '\n' + lines[lineIdx]!;
        second = rawLine.indexOf(delim, first + 3);
      }
      if (second < 0) throw new AgentImportError('SOURCE_EXPORT_INVALID');
      const body = rawLine.slice(first + 3, second);
      rawLine = rawLine.slice(0, first) + JSON.stringify(body) + rawLine.slice(second + 3);
    }
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const keys = splitDotted(line.slice(2, -2));
      const parent = ensureTable(root, keys.slice(0, -1));
      const leaf = keys.at(-1)!;
      const arr = parent[leaf];
      const next: Record<string, unknown> = {};
      if (arr === undefined) parent[leaf] = [next];
      else if (Array.isArray(arr)) arr.push(next);
      else throw new AgentImportError('SOURCE_EXPORT_INVALID');
      current = next;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      current = ensureTable(root, splitDotted(line.slice(1, -1)));
      continue;
    }
    const eq = findTopLevelEq(line);
    if (eq < 0) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    const keys = splitDotted(line.slice(0, eq));
    const target = ensureTable(current, keys.slice(0, -1));
    const leaf = keys.at(-1)!;
    if (Object.hasOwn(target, leaf)) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    target[leaf] = parseValue(line.slice(eq + 1));
  }
  return root;
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: '"' | '\'' | undefined;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === '\'') quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === sep) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function findTopLevelEq(input: string): number {
  let quote: '"' | '\'' | undefined;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === '\'') quote = ch;
    else if (ch === '=') return i;
  }
  return -1;
}

function assertAssignment(key: string, value: string): void {
  if (grokCredentialField(key, value)) assertPlaceholderSecret(value);
  assertNoResourceUrlCredentials(value);
}

function sanitizeGrokBotResource(name: string, bytes: Buffer): { bytes: Buffer; text?: string } {
  const structured = /\.(?:json|ya?ml|toml)$/i.test(name);
  const assignments = /\.(?:ini|cfg|conf|properties)$/i.test(name);
  const declaredText = structured || assignments || /\.(?:md|txt|py|js|[cm]js|ts|sh|ps1)$/i.test(name);
  const decoded = decodeGrokText(bytes, declaredText);
  if (!decoded) return { bytes };
  const { text, encoding } = decoded;
  const content = text.replace(/^\uFEFF/, '');
  assertNoResourceUrlCredentials(content);
  const inspectConfig = (value: unknown) => assertNoSecretKeys(value);
  const skillEntry = /(?:^|\/)SKILL\.md$/i.test(name);
  const frontmatter = skillEntry
    ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1]
    : undefined;
  if (structured || frontmatter !== undefined) {
    try {
      if (/\.json$/i.test(name)) inspectConfig(parseUnambiguousJson(content));
      else if (/\.toml$/i.test(name)) inspectConfig(parseSimpleToml(content));
      else yaml.loadAll(frontmatter ?? content, inspectConfig, { schema: yaml.JSON_SCHEMA });
    } catch (error) {
      if (error instanceof AgentImportError) throw error;
      throw new AgentImportError('SOURCE_EXPORT_INVALID');
    }
  } else if (/\.properties$/i.test(name)) {
    for (const [key, value] of propertyAssignments(content)) assertAssignment(key, value);
  } else if (assignments) {
    for (const [, key, value] of content.matchAll(/^[\t ]*["']?([\w.-]+)["']?[\t ]*[:=][\t ]*(.*)$/gm)) {
      const scalar = (value ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
      assertAssignment(key ?? '', scalar);
    }
  }
  const sanitized = sanitizeGrokBotText(skillEntry ? content : text);
  if (skillEntry) return { bytes: encoding === 'utf-8' && sanitized === text ? bytes : Buffer.from(sanitized, 'utf8'), text: sanitized };
  if (sanitized === text) return { bytes, text };
  const encoded = Buffer.from(sanitized, encoding === 'utf-8' ? 'utf8' : 'utf16le');
  return { bytes: encoding === 'utf-16be' ? encoded.swap16() : encoded, text: sanitized };
}

function parseMarkdownExportDocument(rawText: string): Record<string, unknown> | undefined {
  const text = rawText.replace(/\r\n/g, '\n').trim();
  if (!text) return undefined;

  for (const [, key, val] of text.matchAll(/^[\t ]*[-*]?[\t ]*\*{0,2}([A-Za-z0-9_.-]+)\*{0,2}[\t ]*:[\t ]*(.+)$/gm)) {
    if (key && val && grokCredentialField(key, val.trim())) {
      assertPlaceholderSecret(val.trim());
    }
  }
  assertNoResourceUrlCredentials(text);

  let name = '';
  let title = '';
  let body = text;
  const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (fm) {
    try {
      const meta = object(yaml.load(fm[1]!, { schema: yaml.JSON_SCHEMA }));
      assertNoSecretKeys(meta);
      name = string(meta.name).trim();
      title = string(meta.title || meta.role).trim();
      body = fm[2] ?? '';
    } catch (err) {
      if (err instanceof AgentImportError) throw err;
    }
  }

  const lines = body.split('\n');
  interface Section { level: number; heading: string; lines: string[] }
  const sections: Section[] = [];
  let preamble: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
    }
    const h = !inFence ? /^(#{1,3})\s+(.+?)\s*$/.exec(line) : null;
    if (h) {
      const level = h[1]!.length;
      const heading = h[2]!.trim();
      if (level === 1 && !name) {
        const cleaned = heading.replace(/^(?:grok\s+bot(?:\s+export)?\s*[:—-]\s*)/i, '').trim();
        name = cleaned || heading;
        continue;
      }
      sections.push({ level, heading, lines: [] });
      continue;
    }
    if (sections.length === 0) preamble.push(line);
    else sections.at(-1)!.lines.push(line);
  }

  for (const line of preamble) {
    const mName = /^\*{0,2}(?:Name|Bot|Assistant|名称)\*{0,2}\s*:\s*(.+)$/i.exec(line.trim());
    if (mName && !name) { name = mName[1]!.trim(); continue; }
    const mRole = /^\*{0,2}(?:Role|Title|角色|头衔)\*{0,2}\s*:\s*(.+)$/i.exec(line.trim());
    if (mRole && !title) { title = mRole[1]!.trim(); }
  }
  preamble = preamble.filter(l => !/^\*{0,2}(?:Name|Bot|Assistant|Role|Title|名称|角色|头衔)\*{0,2}\s*:/i.test(l.trim()));

  if (sections.length === 0 && !name) return undefined;

  let instructions = '';
  const memories: Array<Record<string, unknown> | string> = [];
  const userFacts: string[] = [];
  const skills: Array<Record<string, unknown>> = [];
  const routines: Array<Record<string, unknown>> = [];
  const apps: Array<Record<string, unknown>> = [];

  type TopCategory = 'instructions' | 'role' | 'memories' | 'user_facts' | 'skills' | 'routines' | 'apps' | 'other';
  let currentCategory: TopCategory = 'other';

  const classifyHeading = (heading: string): TopCategory => {
    const h = heading.toLowerCase();
    if (/\b(?:persona|instructions?|system\s*prompt|rules|guidelines)\b|指令|设定|人设/.test(h)) return 'instructions';
    if (/^(?:role|title|角色|头衔)$/i.test(h)) return 'role';
    if (/\b(?:user\s*facts?|about\s*(?:the\s*)?user|about\s*me|preferences)\b|用户事实|关于用户/.test(h)) return 'user_facts';
    if (/\b(?:memor(?:y|ies)|facts|knowledge)\b|记忆/.test(h)) return 'memories';
    if (/\bskills?\b|技能/.test(h)) return 'skills';
    if (/\b(?:routines?|automations?|scheduled?\s*tasks?|schedules?|cron|tasks?)\b|定时|自动化/.test(h)) return 'routines';
    if (/\b(?:apps?|connectors?|plugins?|integrations?|mcp)\b|连接器|应用|插件/.test(h)) return 'apps';
    return 'other';
  };

  const bulletItems = (rawLines: string[]): string[] => {
    const items: string[] = [];
    for (const line of rawLines) {
      const m = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
      if (m) items.push(m[1]!.trim());
      else if (items.length > 0 && line.trim() && /^\s{2,}/.test(line)) {
        items[items.length - 1] += ' ' + line.trim();
      }
    }
    return items;
  };

  const parseRoutineBlock = (routineName: string, blockLines: string[]): Record<string, unknown> => {
    let instruction = '';
    let trigger = '';
    let scheduleCron = '';
    let timezone = '';
    let active = true;
    let contextNotes = '';
    let delivery = '';
    const dependencies: string[] = [];
    const freeLines: string[] = [];

    const fullBlock = blockLines.join('\n');
    const codeMatch = /```(?:text|markdown|prompt)?\s*\n([\s\S]*?)\n```/i.exec(fullBlock);
    const linesWithoutFence = codeMatch
      ? fullBlock.replace(codeMatch[0], '').split('\n')
      : blockLines;
    if (codeMatch?.[1]?.trim()) instruction = codeMatch[1].trim();

    for (const raw of linesWithoutFence) {
      const kv = /^\s*(?:[-*+]\s*)?\*{0,2}([A-Za-z0-9_ -]+)\*{0,2}\s*:\s*(.+)$/.exec(raw);
      if (kv) {
        const k = kv[1]!.trim().toLowerCase();
        const v = kv[2]!.trim().replace(/^`|`$/g, '');
        if (k === 'cron' || k === 'schedule_cron' || k === 'schedule cron') {
          scheduleCron = v;
          continue;
        }
        if (k === 'schedule') {
          if (/^(?:\S+\s+){4}\S+$/.test(v)) scheduleCron = v;
          else trigger = trigger || v;
          continue;
        }
        if (k === 'trigger' || k === 'original trigger') {
          const cronInTrigger = /([0-9*,/-]+(?:\s+[0-9*,/-]+){4})(?:\s*\(([^)]+)\))?/.exec(v);
          if (cronInTrigger) {
            scheduleCron = scheduleCron || cronInTrigger[1]!;
            if (cronInTrigger[2]) timezone = timezone || cronInTrigger[2].trim();
          }
          trigger = v.split('·')[0]!.trim().toLowerCase();
          continue;
        }
        if (k === 'timezone' || k === 'tz') { timezone = v; continue; }
        if (k === 'active' || k === 'enabled' || k === 'status' || k === 'state') {
          active = !/^(?:false|no|paused|disabled|off|inactive)$/i.test(v);
          continue;
        }
        if (k === 'prompt' || k === 'instruction' || k === 'instructions') {
          instruction = instruction ? `${instruction}\n${v}` : v;
          continue;
        }
        if (k === 'context' || k === 'context_notes' || k === 'context notes' || k === 'notes') {
          contextNotes = v;
          continue;
        }
        if (k === 'delivery' || k === 'expected delivery') { delivery = v; continue; }
        if (k === 'dependencies' || k === 'tools') {
          dependencies.push(...v.split(',').map(s => s.trim()).filter(Boolean));
          continue;
        }
      }
      if (raw.trim()) freeLines.push(raw.trim());
    }
    if (!instruction && freeLines.length) instruction = freeLines.join('\n');
    return {
      name: routineName,
      instruction: instruction || routineName,
      ...(trigger ? { trigger } : {}),
      ...(scheduleCron ? { schedule_cron: scheduleCron } : {}),
      ...(timezone ? { timezone } : {}),
      active,
      ...(contextNotes ? { context_notes: contextNotes } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      ...(delivery ? { delivery } : {}),
    };
  };

  for (const sec of sections) {
    if (sec.level <= 2) {
      currentCategory = classifyHeading(sec.heading);
      const textContent = sec.lines.join('\n').trim();
      if (currentCategory === 'role') {
        if (!title && textContent) title = textContent.split('\n')[0]!.trim();
      } else if (currentCategory === 'instructions') {
        if (textContent) instructions = instructions ? `${instructions}\n\n${textContent}` : textContent;
      } else if (currentCategory === 'memories') {
        for (const item of bulletItems(sec.lines)) {
          const topicMatch = /^\*\*(.+?)\*\*\s*:\s*(.+)$/.exec(item) ?? /^\[([^\]]+)\]\s*(.+)$/.exec(item);
          if (topicMatch) memories.push({ topic: topicMatch[1]!.trim(), content: topicMatch[2]!.trim() });
          else memories.push(item);
        }
      } else if (currentCategory === 'user_facts') {
        userFacts.push(...bulletItems(sec.lines));
      } else if (currentCategory === 'skills') {
        for (const item of bulletItems(sec.lines)) {
          const m = /^\*\*(.+?)\*\*\s*(?:[:—-]\s*(.+))?$/.exec(item);
          if (m) skills.push({ name: m[1]!.trim(), description: m[2]?.trim() ?? '', instructions: m[2]?.trim() ?? m[1]!.trim() });
          else skills.push({ name: item.slice(0, 60), instructions: item });
        }
      } else if (currentCategory === 'routines') {
        for (const item of bulletItems(sec.lines)) {
          const m = /^\*\*(.+?)\*\*(?:\s*\(([^)]+)\))?\s*(?:[:—-]\s*(.+))?$/.exec(item);
          if (m) {
            const meta = (m[2] ?? '').trim();
            const cronMatch = /^([0-9*,/-]+(?:\s+[0-9*,/-]+){4})(?:\s*[,;]\s*([A-Za-z0-9_+-]+\/[A-Za-z0-9_+-]+|UTC))?$/i.exec(meta);
            routines.push({
              name: m[1]!.trim(),
              instruction: (m[3] ?? m[1]!).trim(),
              ...(cronMatch ? { schedule_cron: cronMatch[1]!, ...(cronMatch[2] ? { timezone: cronMatch[2] } : {}) }
                : meta ? { trigger: meta.toLowerCase() } : {}),
              active: false,
            });
          } else {
            routines.push({ name: item.slice(0, 80), instruction: item, active: false });
          }
        }
      } else if (currentCategory === 'apps') {
        for (const item of bulletItems(sec.lines)) {
          const m = /^\*\*(.+?)\*\*(?:\s*\((https?:\/\/[^)\s]+)\))?\s*(?:[:—-]\s*(.+))?$/.exec(item);
          if (m) apps.push({ name: m[1]!.trim(), ...(m[2] ? { url: m[2].trim() } : {}), ...(m[3] ? { notes: m[3].trim() } : {}) });
          else apps.push({ name: item });
        }
      }
    } else if (sec.level === 3) {
      const subText = sec.lines.join('\n').trim();
      if (currentCategory === 'skills') {
        skills.push({ name: sec.heading, instructions: subText || sec.heading });
      } else if (currentCategory === 'routines') {
        routines.push(parseRoutineBlock(sec.heading, sec.lines));
      } else if (currentCategory === 'memories') {
        for (const item of bulletItems(sec.lines)) {
          const isUserSection = /about\s*(?:the\s*)?user|about\s*me|user\s*facts|关于用户/i.test(sec.heading);
          if (isUserSection) userFacts.push(item);
          else memories.push({ topic: sec.heading, content: item });
        }
      } else if (currentCategory === 'instructions') {
        if (subText) instructions = instructions ? `${instructions}\n\n### ${sec.heading}\n${subText}` : `### ${sec.heading}\n${subText}`;
      }
    }
  }

  if (!instructions && preamble.join('\n').trim()) {
    instructions = preamble.join('\n').trim();
  }

  const hasStructuredData = Boolean(
    instructions || memories.length || userFacts.length || skills.length || routines.length || apps.length,
  );
  if (!hasStructuredData) return undefined;
  if (!name && !(instructions && (memories.length || userFacts.length || skills.length || routines.length))) {
    return undefined;
  }

  return {
    format: 'joko-grok-bot-export',
    version: 1,
    bots: [
      {
        name: name || 'Grok Partner',
        ...(title ? { title } : {}),
        instructions,
        memories,
        user_facts: userFacts,
        skills,
        routines,
        apps,
      },
    ],
  };
}

function extractExportDocument(text: string): Record<string, unknown> {
  const direct = tryParseJsonObject(text);
  if (direct) return direct;

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  const fencedCandidates: string[] = [];
  for (let match = fenceRe.exec(text); match; match = fenceRe.exec(text)) {
    if (match[1]) fencedCandidates.push(match[1]);
  }
  for (const candidate of fencedCandidates.reverse()) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed) return parsed;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJsonObject(text.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }

  const markdownDoc = parseMarkdownExportDocument(text);
  if (markdownDoc) return markdownDoc;

  throw new AgentImportError('SOURCE_EXPORT_INVALID');
}

export interface NormalizedGrokSkill {
  key: string;
  name: string;
  description: string;
  files: ImportFile[];
  enabled?: false;
  issue?: 'SKILL_ATTACHMENT_UNSUPPORTED' | 'IMPORT_ITEM_FAILED';
}

type GrokZipFiles = Map<string, { bytes: Buffer; executable: boolean } | null>;

export interface NormalizedGrokRoutine {
  name: string;
  instruction: string;
  trigger: string;
  scheduleCron?: string;
  scheduleObject?: Record<string, unknown>;
  timezone?: string;
  active: boolean;
  contextNotes?: string;
  dependencies: string[];
  delivery?: string;
  raw: Record<string, unknown>;
}

export interface NormalizedGrokMemory {
  content: string;
  role: 'reference' | 'user';
  topic?: string;
  dependsOnGrokBot?: boolean;
}

export interface NormalizedGrokApp {
  name: string;
  url?: string;
  reviewAddress?: string;
  transport?: 'http' | 'sse';
  notes?: string;
}

export interface NormalizedGrokBot {
  key: string;
  name: string;
  title: string;
  instructions: string;
  avatarBytes?: Buffer;
  memories: NormalizedGrokMemory[];
  skills: NormalizedGrokSkill[];
  routines: NormalizedGrokRoutine[];
  apps: NormalizedGrokApp[];
  workspaceFiles: string[];
  exportedAt?: string;
}

function normalizePosixZipPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  if (!normalized || /^(?:\/|[A-Za-z]:)/.test(normalized) || normalized.includes('\0')
    || normalized.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new AgentImportError('SOURCE_LINK_OUTSIDE_FOLDER');
  }
  return normalized;
}

function buildSkillMarkdown(name: string, description: string, instructions: string): string {
  const cleanName = sanitizeGrokBotText(name).replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'imported-skill';
  const cleanDescription = sanitizeGrokBotText(description || `Imported from Grok Bot: ${cleanName}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 400);
  const body = sanitizeGrokBotText(instructions).trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(body)) return body;
  const yamlQuote = (v: string) => JSON.stringify(v);
  return `---\nname: ${yamlQuote(cleanName)}\ndescription: ${yamlQuote(cleanDescription)}\n---\n\n${body || cleanDescription}\n`;
}

function normalizeInlineSkill(raw: Record<string, unknown>, index: number): NormalizedGrokSkill | undefined {
  const name = sanitizeGrokBotText(string(raw.name) || string(raw.title)).trim();
  const instructions = sanitizeGrokBotText(string(raw.instructions) || string(raw.content) || string(raw.body) || string(raw.markdown)).trim();
  const description = sanitizeGrokBotText(string(raw.description) || string(raw.summary)).trim();
  if (!name && !instructions) return undefined;
  const resolvedName = name || `skill-${index + 1}`;
  const md = buildSkillMarkdown(resolvedName, description, instructions);
  return {
    key: slugify(resolvedName, `skill-${index + 1}`),
    name: resolvedName.slice(0, 80),
    description: (description || 'Imported from Grok Bot').slice(0, 200),
    ...(raw.enabled === false ? { enabled: false } : {}),
    files: [{ name: 'SKILL.md', bytes: sanitizeGrokBotResource('SKILL.md', Buffer.from(md, 'utf8')).bytes, executable: false }],
  };
}

function normalizeMemories(raw: Record<string, unknown>): NormalizedGrokMemory[] {
  const result: NormalizedGrokMemory[] = [];
  const pushMemory = (item: unknown, role: 'reference' | 'user') => {
    if (typeof item === 'string') {
      const content = sanitizeGrokBotText(item).trim();
      if (content) result.push({ content, role });
      return;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const content = sanitizeGrokBotText(string(rec.content) || string(rec.fact) || string(rec.text) || string(rec.summary)).trim();
      if (!content) return;
      const topic = sanitizeGrokBotText(string(rec.topic) || string(rec.category)).trim() || undefined;
      const dependsOnGrokBot = rec.depends_on_grok_bot === true || rec.dependsOnGrokBot === true ? true : undefined;
      result.push({ content, role, topic, dependsOnGrokBot });
    }
  };
  if (Array.isArray(raw.memories)) for (const item of raw.memories) pushMemory(item, 'reference');
  if (Array.isArray(raw.user_facts)) for (const item of raw.user_facts) pushMemory(item, 'user');
  if (Array.isArray(raw.userFacts)) for (const item of raw.userFacts) pushMemory(item, 'user');
  return result;
}

function normalizeRoutines(raw: Record<string, unknown>): NormalizedGrokRoutine[] {
  const rows = Array.isArray(raw.routines) ? raw.routines
    : Array.isArray(raw.automations) ? raw.automations
      : Array.isArray(raw.scheduled_tasks) ? raw.scheduled_tasks : [];
  const result: NormalizedGrokRoutine[] = [];
  for (const [index, entry] of rows.entries()) {
    const rec: Record<string, unknown> = JSON.parse(JSON.stringify(object(entry), (_key, value: unknown) =>
      typeof value === 'string' ? sanitizeGrokBotText(value) : value));
    const name = sanitizeGrokBotText(string(rec.name) || string(rec.title)).trim() || `Routine ${index + 1}`;
    const instruction = sanitizeGrokBotText(string(rec.instruction) || string(rec.prompt) || string(rec.description)).trim();
    if (!instruction && !string(rec.name).trim()) continue;
    const scheduleCron = sanitizeGrokBotText(string(rec.schedule_cron) || string(rec.cron) || string(rec.scheduleCron)).trim() || undefined;
    const trigger = string(rec.trigger).trim().toLowerCase() || (rec.schedule || scheduleCron ? 'schedule' : 'other');
    const scheduleObject = rec.schedule && typeof rec.schedule === 'object' && !Array.isArray(rec.schedule)
      ? rec.schedule as Record<string, unknown>
      : undefined;
    const timezone = sanitizeGrokBotText(string(rec.timezone) || string(rec.tz)).trim() || undefined;
    const active = rec.active !== false && rec.enabled !== false && string(rec.state) !== 'paused';
    const contextNotes = sanitizeGrokBotText(string(rec.context_notes) || string(rec.contextNotes) || string(rec.notes)).trim() || undefined;
    const dependencies = Array.isArray(rec.dependencies)
      ? rec.dependencies.map(item => sanitizeGrokBotText(string(item)).trim()).filter(Boolean)
      : [];
    const delivery = sanitizeGrokBotText(string(rec.delivery) || string(rec.output) || string(rec.target)).trim() || undefined;
    result.push({
      name: name.slice(0, 160),
      instruction: instruction || name,
      trigger,
      scheduleCron,
      scheduleObject,
      timezone,
      active,
      contextNotes,
      dependencies,
      delivery,
      raw: rec,
    });
  }
  return result;
}

function normalizeApps(raw: Record<string, unknown>): NormalizedGrokApp[] {
  const rows = GROK_APP_FIELDS.flatMap(field => Array.isArray(raw[field]) ? raw[field] : []);
  const seen = new Set<string>();
  const result: NormalizedGrokApp[] = [];
  for (const entry of rows) {
    let name = '';
    let url: string | undefined;
    let reviewAddress: string | undefined;
    let notes: string | undefined;
    let transport: NormalizedGrokApp['transport'];
    if (typeof entry === 'string') {
      name = sanitizeGrokBotText(entry).trim();
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      name = sanitizeGrokBotText(string(rec.name) || string(rec.id) || string(rec.app)).trim();
      const rawUrl = (GROK_APP_URL_FIELDS.map(field => string(rec[field])).find(Boolean) ?? '').trim();
      const parsed = parseGrokConnectorUrl(rawUrl);
      if (parsed) {
        url = rawUrl;
        if (parsed.protocol === 'http:') {
          const privateValues = new Set(urlCredentialValues(rawUrl, true));
          const route: string[] = [];
          for (const segment of parsed.pathname.split('/').filter(Boolean)) {
            if (privateValues.has(segment)) break;
            route.push(segment);
          }
          reviewAddress = sanitizeGrokBotText(parsed.origin + (route.length ? '/' + route.join('/') : ''));
        }
      }
      const declared = string(rec.transport).trim().toLowerCase().replace(/[-_]/g, '');
      if (declared === 'sse') transport = 'sse';
      else if (!declared || declared === 'http' || declared === 'streamablehttp') transport = 'http';
      notes = sanitizeGrokBotText(string(rec.notes) || string(rec.description) || string(rec.purpose)).trim() || undefined;
    }
    if (!name) continue;
    const dedupeKey = `${name.toLowerCase()}::${url ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({ name: name.slice(0, 100), url, notes, transport, reviewAddress });
  }
  return result;
}

function convertScheduleToTrigger(routine: NormalizedGrokRoutine, defaultTimezone: string): { trigger?: ImportedRoutineTrigger; summary: string; unsupported?: boolean } {
  const timezone = routine.timezone || defaultTimezone;
  if (!SCHEDULE_TRIGGERS.has(routine.trigger)) {
    return { summary: `${routine.trigger} (event trigger)`, unsupported: true };
  }
  if (routine.scheduleCron) {
    return {
      trigger: { id: 'time', kind: 'cron', expression: routine.scheduleCron, timezone },
      summary: `${routine.scheduleCron} (${timezone})`,
    };
  }
  const sched = routine.scheduleObject;
  if (!sched) {
    return { summary: routine.trigger || 'schedule', unsupported: true };
  }
  const kind = string(sched.kind).toLowerCase();
  const parseTime = (value: string): [number, number] | undefined => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) return undefined;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
    return [hour, minute];
  };
  if (kind === 'hourly') {
    const minute = Number(sched.minute);
    if (Number.isInteger(minute) && minute >= 0 && minute <= 59) {
      const expression = `${minute} * * * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'daily') {
    const hm = parseTime(string(sched.time));
    if (hm) {
      const expression = `${hm[1]} ${hm[0]} * * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'weekdays') {
    const hm = parseTime(string(sched.time));
    if (hm) {
      const expression = `${hm[1]} ${hm[0]} * * 1-5`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'weekly') {
    const hm = parseTime(string(sched.time));
    const weekday = Number(sched.weekday);
    if (hm && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6) {
      const expression = `${hm[1]} ${hm[0]} * * ${weekday}`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'monthly') {
    const hm = parseTime(string(sched.time));
    const day = Number(sched.day);
    if (hm && Number.isInteger(day) && day >= 1 && day <= 31) {
      const expression = `${hm[1]} ${hm[0]} ${day} * *`;
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  } else if (kind === 'interval') {
    const amount = Number(sched.amount);
    const unit = string(sched.unit).toLowerCase();
    const mult = unit === 'minutes' ? 60_000 : unit === 'hours' ? 3_600_000 : unit === 'days' ? 86_400_000 : 0;
    if (Number.isFinite(amount) && amount > 0 && mult > 0) {
      const intervalMs = Math.round(amount * mult);
      if (intervalMs >= 60_000) {
        return { trigger: { id: 'time', kind: 'interval', intervalMs }, summary: `Every ${amount} ${unit}` };
      }
    }
  } else if (kind === 'custom') {
    const expression = string(sched.expression).trim();
    if (expression) {
      return { trigger: { id: 'time', kind: 'cron', expression, timezone }, summary: `${expression} (${timezone})` };
    }
  }
  return { summary: JSON.stringify(sched).slice(0, 80), unsupported: true };
}

const ACCEPTED_EXPORT_FORMATS = new Set([
  'joko-grok-bot-export',
  'grok-bot-export',
  'openbot-agent-import',
]);

function isCompatibleFormat(format: string): boolean {
  if (!format) return true;
  if (ACCEPTED_EXPORT_FORMATS.has(format)) return true;
  return /^[a-z0-9]+-grok-bot-export$/.test(format);
}

function manifestBotRecords(doc: Record<string, unknown>): Record<string, unknown>[] {
  const format = string(doc.format).trim().toLowerCase();
  if (!isCompatibleFormat(format)) {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  let rawBots: Record<string, unknown>[] = [];
  if (Array.isArray(doc.bots)) {
    rawBots = doc.bots.map(object);
  } else if (Array.isArray(doc.agents)) {
    rawBots = doc.agents.map(object);
  } else if (
    string(doc.name).trim()
    && (string(doc.instructions).trim() || string(doc.description).trim() || Array.isArray(doc.memories)
      || Array.isArray(doc.skills) || Array.isArray(doc.routines) || Array.isArray(doc.automations)
      || Array.isArray(doc.scheduled_tasks))
  ) {
    rawBots = [doc];
  } else {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }

  if (!rawBots.length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  if (rawBots.length > MAX_BOTS_PER_EXPORT) throw new AgentImportError('SOURCE_TOO_MANY_ITEMS');
  return rawBots;
}

function parseDocumentBots(doc: Record<string, unknown>, budget: ImportReadBudget, zipFiles?: GrokZipFiles): NormalizedGrokBot[] {
  const exportedAt = sanitizeGrokBotText(string(doc.exported_at) || string(object(doc.source).exportedAt)).trim() || undefined;
  const rawBots = manifestBotRecords(doc);
  assertNoSecretKeys(doc, new Set(rawBots));

  const usedKeys = new Set<string>();
  const bots: NormalizedGrokBot[] = [];

  for (const [index, raw] of rawBots.entries()) {
    const name = sanitizeGrokBotText(string(raw.name)).trim().slice(0, 120);
    if (!name) continue;
    for (const field of ['memories', 'user_facts', 'userFacts', 'skills', 'routines', 'automations', 'scheduled_tasks', 'apps', 'connectors', 'plugins']) {
      const rows = raw[field];
      if (Array.isArray(rows)) budget.reserve(rows.length * 256);
    }
    const baseKey = slugify(string(raw.key) || name, `bot-${index + 1}`);
    let key = baseKey;
    for (let suffix = 2; usedKeys.has(key); suffix++) key = `${baseKey}-${suffix}`;
    usedKeys.add(key);

    const title = sanitizeGrokBotText(string(raw.title)).trim().slice(0, 200);
    const inlineInstructions = sanitizeGrokBotText(string(raw.instructions)).trim();
    let instructions = inlineInstructions || sanitizeGrokBotText(string(raw.description)).trim();

    let avatarBytes: Buffer | undefined;
    const avatarField = string(raw.avatar).trim();
    if (avatarField && zipFiles) {
      const normalizedAvatar = normalizePosixZipPath(avatarField);
      const bytes = zipFiles.get(normalizedAvatar)?.bytes;
      if (bytes && validateAvatarBuffer(bytes)) {
        avatarBytes = bytes;
      }
    }

    const workspaceFiles: string[] = [];
    const filesFolder = string(raw.files).trim();
    if (filesFolder && zipFiles) {
      const prefix = `${normalizePosixZipPath(filesFolder).replace(/\/+$/, '')}/`;
      for (const [entryPath, file] of zipFiles) {
        if (!entryPath.startsWith(prefix)) continue;
        const rel = entryPath.slice(prefix.length);
        if (!rel) continue;
        if (rel === 'INSTRUCTIONS.md' && file) {
          const full = sanitizeGrokBotResource(rel, file.bytes).text!.trim();
          if (full) {
            instructions = inlineInstructions && inlineInstructions !== full
              ? `${inlineInstructions}\n\n${full}` : full;
          }
        } else {
          workspaceFiles.push(sanitizeGrokBotText(rel));
        }
      }
      workspaceFiles.sort();
    }

    const skills: NormalizedGrokSkill[] = [];
    const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
    for (const [skillIndex, entry] of rawSkills.entries()) {
      if (typeof entry === 'string' && zipFiles) {
        const prefix = `${normalizePosixZipPath(entry).replace(/\/+$/, '')}/`;
        const files: ImportFile[] = [];
        let issue: NormalizedGrokSkill['issue'];
        for (const [entryPath, file] of zipFiles) {
          if (!entryPath.startsWith(prefix)) continue;
          const rel = entryPath.slice(prefix.length);
          if (!rel) continue;
          if (sanitizeGrokBotText(rel) !== rel) throw new AgentImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
          if (!file) { issue = 'SKILL_ATTACHMENT_UNSUPPORTED'; continue; }
          const resource = sanitizeGrokBotResource(rel, file.bytes);
          budget.reserveFile(Math.max(file.bytes.length, resource.bytes.length));
          files.push({
            name: rel,
            bytes: resource.bytes,
            executable: file.executable,
          });
        }
        if (!files.some(file => file.name === 'SKILL.md' && file.bytes.length)) issue ??= 'IMPORT_ITEM_FAILED';
        const folderName = sanitizeGrokBotText(path.posix.basename(prefix.slice(0, -1))) || `skill-${skillIndex + 1}`;
        skills.push({
          key: slugify(folderName, `skill-${skillIndex + 1}`),
          name: folderName.slice(0, 80),
          description: '',
          files: issue ? [] : files,
          issue,
        });
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const inline = normalizeInlineSkill(entry as Record<string, unknown>, skillIndex);
        if (inline) skills.push(inline);
      }
    }

    const originalSkillKeys = new Set(skills.map(skill => skill.key));
    const nextSkillSuffix = new Map<string, number>();
    for (const skill of skills) {
      const base = skill.key;
      let suffix = nextSkillSuffix.get(base);
      if (suffix !== undefined) {
        do { skill.key = `${base}-${suffix++}`; } while (originalSkillKeys.has(skill.key));
      }
      nextSkillSuffix.set(base, suffix ?? 2);
    }

    bots.push({
      key,
      name,
      title,
      instructions,
      avatarBytes,
      memories: normalizeMemories(raw),
      skills,
      routines: normalizeRoutines(raw),
      apps: normalizeApps(raw),
      workspaceFiles,
      exportedAt,
    });
  }

  if (!bots.length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  return bots;
}

interface ParsedZipEntry {
  rawName: string;
  isDir: boolean;
  unixMode?: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function listZipCentralDirectory(buffer: Buffer): ParsedZipEntry[] {
  if (buffer.length < 22) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  const minEocd = Math.max(0, buffer.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minEocd; pos--) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  if (totalEntries > MAX_ZIP_FILES) throw new AgentImportError('SOURCE_TOO_MANY_FILES');
  if (cdOffset + cdSize > eocdOffset) throw new AgentImportError('SOURCE_EXPORT_INVALID');

  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AgentImportError('SOURCE_EXPORT_INVALID');
    }
    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    if ((flags & 0x01) !== 0) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new AgentImportError('SOURCE_EXPORT_INVALID');
    }
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const unixMode = (versionMadeBy >>> 8) === 3 ? (externalAttrs >>> 16) & 0xffff : undefined;
    const isDir = rawName.endsWith('/')
      || (unixMode !== undefined && (unixMode & 0o170000) === 0o040000)
      || ((externalAttrs & 0x10) !== 0 && uncompressedSize === 0);
    entries.push({
      rawName,
      isDir,
      unixMode,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nextCursor;
  }
  return entries;
}

async function readBoundedZipEntry(buffer: Buffer, entry: ParsedZipEntry, available: number, budget: ImportReadBudget): Promise<Buffer> {
  if (entry.uncompressedSize > available) throw new AgentImportError('SOURCE_SNAPSHOT_TOO_LARGE');
  const loc = entry.localHeaderOffset;
  if (loc + 30 > buffer.length || buffer.readUInt32LE(loc) !== 0x04034b50) {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  const localNameLen = buffer.readUInt16LE(loc + 26);
  const localExtraLen = buffer.readUInt16LE(loc + 28);
  const dataStart = loc + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  budget.reserveFile(entry.uncompressedSize);

  const compressed = buffer.subarray(dataStart, dataEnd);
  let bytes: Buffer;
  try {
    if (entry.method === 0) bytes = Buffer.from(compressed);
    else if (entry.method === 8) bytes = await inflateZipEntry(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    else throw new Error('Unsupported ZIP compression');
  } catch {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  if (bytes.length !== entry.uncompressedSize || (crc32(bytes) >>> 0) !== (entry.crc >>> 0)) {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  return bytes;
}

async function readZipExport(buffer: Buffer, budget: ImportReadBudget): Promise<{ doc: Record<string, unknown>; zipFiles: GrokZipFiles }> {
  if (buffer.length > MAX_ZIP_FILE_BYTES) throw new AgentImportError('SOURCE_FILE_TOO_LARGE');
  const allEntries = listZipCentralDirectory(buffer);
  const rawEntries = allEntries.filter(entry => !entry.isDir);

  const normalizedPaths = rawEntries.map(entry => {
    if (typeof entry.unixMode === 'number' && (entry.unixMode & 0o170000) === 0o120000) {
      throw new AgentImportError('SOURCE_LINK_OUTSIDE_FOLDER');
    }
    return { entry, path: normalizePosixZipPath(entry.rawName) };
  });
  const realEntries = normalizedPaths.filter(item => !item.path.startsWith('__MACOSX/') && path.posix.basename(item.path) !== '.DS_Store');
  const topSegments = new Set(realEntries.map(item => item.path.split('/')[0]));
  const manifestRe = /^(?:joko-import|joko-grok-bot-export|openbot-import|grok-bot-export|[a-z0-9]+-grok-bot-export|[a-z0-9]+-import)\.json$/i;
  const hasRootManifest = realEntries.some(item => manifestRe.test(item.path));
  const stripPrefix = !hasRootManifest && topSegments.size === 1 && realEntries.every(item => item.path.includes('/'))
    ? `${[...topSegments][0]}/`
    : '';

  const zipFiles: GrokZipFiles = new Map();
  let totalBytes = 0;
  for (const item of realEntries) {
    const rel = stripPrefix ? item.path.slice(stripPrefix.length) : item.path;
    if (!rel) continue;
    if (zipFiles.has(rel)) throw new AgentImportError('SOURCE_EXPORT_INVALID');
    if (ZIP_CREDENTIAL_FILE_RE.test(rel)) throw new AgentImportError('SOURCE_EXPORT_CONTAINS_SECRETS');
    if (UNSUPPORTED_ZIP_ENTRY_RE.test(rel)) {
      zipFiles.set(rel, null);
      continue;
    }
    const bytes = await readBoundedZipEntry(buffer, item.entry, MAX_ZIP_UNCOMPRESSED_BYTES - totalBytes, budget);
    totalBytes += bytes.length;
    const mode = item.entry.unixMode;
    zipFiles.set(rel, { bytes, executable: typeof mode === 'number' ? (mode & 0o111) !== 0 : rel.endsWith('.sh') });
  }

  const preferredManifests = ['joko-import.json', 'joko-grok-bot-export.json', 'grok-bot-export.json', 'openbot-import.json'];
  const manifestName = preferredManifests.find(name => zipFiles.has(name))
    ?? [...zipFiles.keys()].find(name => !name.includes('/') && manifestRe.test(name));
  if (!manifestName) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  const manifestBytes = zipFiles.get(manifestName)?.bytes;
  if (!manifestBytes) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  const doc = extractExportDocument(decodeGrokText(manifestBytes, true)!.text);
  return { doc, zipFiles };
}

export async function parseGrokBotExportBuffer(
  filename: string,
  buffer: Buffer,
  budget = createImportBudget(),
): Promise<NormalizedGrokBot[]> {
  return captureImportReads(budget, async scoped => {
    const readBudget = scoped!;
    const isZip = filename.toLowerCase().endsWith('.zip') || (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50);
    if (isZip) {
      const { doc, zipFiles } = await readZipExport(buffer, readBudget);
      return parseDocumentBots(doc, readBudget, zipFiles);
    }
    if (buffer.length > MAX_TEXT_EXPORT_BYTES) throw new AgentImportError('SOURCE_FILE_TOO_LARGE');
    readBudget.reserve(buffer.length);
    return parseDocumentBots(extractExportDocument(decodeGrokText(buffer, true)!.text), readBudget);
  });
}

export async function parseGrokBotExportFromFile(
  filePath: string,
  budget = createImportBudget(),
): Promise<{ bots: NormalizedGrokBot[]; sources: ImportSource[] }> {
  const limit = filePath.toLowerCase().endsWith('.zip') ? MAX_ZIP_FILE_BYTES : MAX_TEXT_EXPORT_BYTES;
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new AgentImportError('SOURCE_NOT_REGULAR_FILE');
  const { bytes } = await readImportFile(dir, resolved, undefined, [], limit);
  const bots = await parseGrokBotExportBuffer(path.basename(resolved), bytes, budget);
  const fileHash = fingerprint(resolved).slice(0, 12);
  const sources: ImportSource[] = bots.map((bot, botIndex) => ({
    kind: 'grok-bot',
    agentId: `${fileHash}-${bot.key}`.slice(0, 120),
    name: bot.name,
    root: dir,
    workspace: dir,
    configFile: resolved,
    grokBot: { origin: 'file', filePath: resolved, botIndex, botKey: bot.key },
  }));
  return { bots, sources };
}

export async function parseGrokBotExportFromText(
  rawText: string,
  budget = createImportBudget(),
): Promise<{ bots: NormalizedGrokBot[]; sources: ImportSource[] }> {
  const length = Buffer.byteLength(rawText);
  if (!length) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  if (length > MAX_TEXT_EXPORT_BYTES) throw new AgentImportError('SOURCE_FILE_TOO_LARGE');
  const { bots, sanitizedInline } = await captureImportReads(budget, async scoped => {
    scoped!.reserve(length);
    const doc = extractExportDocument(rawText);
    const parsedBots = parseDocumentBots(doc, scoped!);
    const connectors = manifestConnectors(manifestBotRecords(doc));
    const sanitized = JSON.stringify(doc, function (this: Record<string, unknown>, key, value: unknown) {
      return typeof value === 'string' && !isPrivateConnectorUrl(connectors, this, key, value) ? sanitizeGrokBotText(value) : value;
    });
    return { bots: parsedBots, sanitizedInline: sanitized };
  });
  const textHash = fingerprint(sanitizedInline).slice(0, 12);
  const virtualRoot = path.resolve(os.tmpdir(), 'joko-grok-bot-paste');
  const virtualConfig = path.join(virtualRoot, 'grok-bot-paste.json');
  const sources: ImportSource[] = bots.map((bot, botIndex) => ({
    kind: 'grok-bot',
    agentId: `paste-${textHash}-${bot.key}`.slice(0, 120),
    name: bot.name,
    root: virtualRoot,
    workspace: virtualRoot,
    configFile: virtualConfig,
    grokBot: { origin: 'text', inlineText: sanitizedInline, botIndex, botKey: bot.key },
  }));
  return { bots, sources };
}

export async function parseGrokBotExport(
  input: string | { text: string } | { filePath: string },
  budget = createImportBudget(),
): Promise<{ bots: NormalizedGrokBot[]; sources: ImportSource[] }> {
  if (typeof input === 'object' && input !== null) {
    if ('filePath' in input) return parseGrokBotExportFromFile(input.filePath, budget);
    if ('text' in input) return parseGrokBotExportFromText(input.text, budget);
  }
  if (typeof input !== 'string' || !input.trim()) {
    throw new AgentImportError('SOURCE_EXPORT_INVALID');
  }
  const trimmed = input.trim();
  const looksInline = trimmed.includes('\n') || trimmed.startsWith('{') || trimmed.startsWith('```') || trimmed.startsWith('#');
  if (!looksInline && path.isAbsolute(trimmed)) {
    const exists = await fs.lstat(trimmed).then(s => s.isFile() || s.isSymbolicLink()).catch(() => false);
    if (exists) return parseGrokBotExportFromFile(trimmed, budget);
  }
  return parseGrokBotExportFromText(input, budget);
}

export async function discoverGrokBotSources(home: string, budget = createImportBudget()): Promise<ImportSource[]> {
  const downloadsDir = path.join(home, 'Downloads');
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(downloadsDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return [];
    throw error;
  }

  const matched: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.') || entry.name.endsWith('.part')) continue;
    if (!DOWNLOAD_EXPORT_PATTERNS.some(pattern => pattern.test(entry.name))) continue;
    const fullPath = path.join(downloadsDir, entry.name);
    try {
      const stat = await fs.lstat(fullPath);
      if (stat.isFile() && !stat.isSymbolicLink()) matched.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore transient Downloads entries disappearing mid-scan.
    }
  }
  matched.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results: ImportSource[] = [];
  for (const candidate of matched.slice(0, MAX_DOWNLOAD_FILES)) {
    try {
      const { sources } = await parseGrokBotExportFromFile(candidate.filePath, budget);
      results.push(...sources);
    } catch {
      // Corrupt or unreadable candidate files in Downloads do not abort discovery.
    }
  }
  return results;
}

export interface InspectGrokBotOptions {
  env?: NodeJS.ProcessEnv;
  budget?: ImportReadBudget;
  assertOwner?: () => void;
  parseRoutineInput?: (value: unknown) => ImportedRoutineInput;
}

export async function inspectGrokBotSource(
  source: ImportSource,
  envOrOptions: NodeJS.ProcessEnv | InspectGrokBotOptions = process.env,
  maybeBudget?: ImportReadBudget,
): Promise<ImportSnapshot> {
  const isOptions = Boolean(
    envOrOptions
    && typeof envOrOptions === 'object'
    && ('parseRoutineInput' in envOrOptions || 'budget' in envOrOptions || 'assertOwner' in envOrOptions || 'env' in envOrOptions),
  );
  const opts: InspectGrokBotOptions = isOptions
    ? (envOrOptions as InspectGrokBotOptions)
    : { env: envOrOptions as NodeJS.ProcessEnv, budget: maybeBudget };
  const assertOwner = opts.assertOwner ?? (() => {});
  const budget = opts.budget ?? maybeBudget ?? createImportBudget(undefined, assertOwner);

  assertOwner();
  const ref = source.grokBot;
  if (!ref) throw new AgentImportError('SOURCE_EXPORT_INVALID');
  const parsed = ref.origin === 'file' && ref.filePath
    ? (await parseGrokBotExportFromFile(ref.filePath, budget)).bots
    : ref.origin === 'text' && ref.inlineText !== undefined
      ? (await parseGrokBotExportFromText(ref.inlineText, budget)).bots
      : [];
  const indexed = parsed[ref.botIndex];
  const bot = indexed?.key === ref.botKey ? indexed : parsed.find(candidate => candidate.key === ref.botKey);
  if (!bot || bot.name !== source.name) throw new AgentImportError('SOURCE_CHANGED');
  return snapshotGrokBot(source, bot, opts);
}

export async function snapshotGrokBot(
  source: ImportSource, bot: NormalizedGrokBot, options: InspectGrokBotOptions,
): Promise<ImportSnapshot> {
  const assertOwner = options.assertOwner ?? (() => {});
  assertOwner();
  const env = options.env ?? process.env;
  const parseRoutine = options.parseRoutineInput ?? defaultParseRoutineInput;
  const items: ImportItem[] = [];
  const reviewMemories: GrokBotReviewMemory[] = [];
  const reviewRoutines: GrokBotReviewRoutine[] = [];
  const reviewApps: GrokBotReviewApp[] = [];

  const personalityParts = [
    bot.title ? `Role: ${bot.title}` : '',
    bot.instructions,
  ].filter(Boolean);
  if (personalityParts.length) {
    items.push({
      view: {
        id: entryId('personality', [bot.key, 'identity']),
        category: 'personality',
        name: bot.title || bot.name,
        description: bot.instructions.slice(0, 160),
        selected: true,
      },
      role: 'identity',
      text: personalityParts.join('\n\n'),
    });
  }

  for (const skill of bot.skills) {
    const slug = normalizeSkillSlug(skill.key) || `skill-${fingerprint(skill.key).slice(0, 8)}`;
    let issue = skill.issue;
    if (!issue) {
      try { validateSkillFiles(slug, skill.files); }
      catch { issue = 'IMPORT_ITEM_FAILED'; }
    }
    items.push({
      view: {
        id: entryId('skill', [bot.key, skill.key]),
        category: 'skills',
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        selected: !issue,
        ...(skill.enabled !== undefined ? { enabled: skill.enabled } : {}),
        ...(issue ? { issues: [issue] } : {}),
      },
      sourceAlias: slug,
      files: skill.files,
      filesComplete: !issue,
      ...(issue ? { captureIssue: 'IMPORT_ITEM_FAILED' } : {}),
    });
  }

  for (const [index, memory] of bot.memories.entries()) {
    const id = entryId(memory.role === 'user' ? 'user-fact' : 'memory', [bot.key, index, memory.content]);
    const label = memory.topic
      ? `${memory.topic}: ${memory.content.slice(0, 64)}`
      : memory.content.slice(0, 72);
    items.push({
      view: {
        id,
        category: 'memory',
        name: label,
        ...(memory.content.length > 72 ? { description: memory.content.slice(0, 160) } : {}),
        selected: false,
      },
      ...(memory.role === 'user' ? { role: 'user' as const } : {}),
      text: memory.content,
    });
    reviewMemories.push({
      entryId: id,
      content: memory.content,
      role: memory.role,
      ...(memory.topic ? { topic: memory.topic } : {}),
      ...(memory.dependsOnGrokBot ? { dependsOnGrokBot: true } : {}),
    });
  }

  for (const app of bot.apps) {
    let appEntryId: string | undefined;
    if (app.url && app.transport && !app.reviewAddress) {
      appEntryId = entryId('mcp', [bot.key, app.name, app.url]);
      items.push({
        view: {
          id: appEntryId,
          category: 'connections',
          name: app.name,
          description: app.notes || app.url,
          selected: false,
        },
        mcp: { name: app.name, url: app.url, transport: app.transport, enabled: true },
      });
    }
    reviewApps.push({
      name: app.name,
      ...(appEntryId ? { entryId: appEntryId } : {}),
      ...(app.url && app.url !== app.reviewAddress ? { url: app.url } : {}),
      ...(app.reviewAddress ? { reviewAddress: app.reviewAddress } : {}),
      ...(app.notes ? { notes: app.notes } : {}),
    });
  }

  const defaultTimezone = env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  for (const [index, routine] of bot.routines.entries()) {
    const id = entryId('automation', [bot.key, index, routine.name, routine.instruction]);
    const converted = convertScheduleToTrigger(routine, defaultTimezone);
    const issues: string[] = [];
    if (converted.unsupported) issues.push('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
    const draft = {
      name: routine.name.slice(0, 200),
      prompt: routine.instruction.slice(0, 100_000),
      enabled: false,
      silentWhenIdle: false,
    };
    let input: ImportedRoutineInput;
    let captureIssue: string | undefined;
    try {
      input = parseRoutine({ ...draft, triggers: converted.trigger ? [converted.trigger] : [] });
    } catch {
      try {
        input = parseRoutine({ ...draft, triggers: [] });
        issues.push('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
      } catch {
        captureIssue = 'SOURCE_AUTOMATION_INVALID';
        issues.unshift(captureIssue);
        input = { ...draft, triggers: [] };
      }
    }
    input = { ...input, enabled: false };
    items.push({
      view: {
        id,
        category: 'automations',
        name: routine.name,
        description: converted.summary,
        selected: false,
        enabled: false,
        ...(issues.length ? { issues: [...new Set(issues)] } : {}),
      },
      automation: {
        sourceId: `grok-bot-${index + 1}-${slugify(routine.name, 'routine')}`.slice(0, 100),
        input,
        original: routine.raw,
        deliveries: [],
        fingerprint: fingerprint(routine.raw),
      },
      ...(captureIssue ? { captureIssue } : {}),
    });
    reviewRoutines.push({
      entryId: id,
      name: routine.name,
      instruction: routine.instruction,
      trigger: routine.trigger,
      scheduleSummary: converted.summary,
      ...(routine.timezone ? { timezone: routine.timezone } : {}),
      active: routine.active,
      ...(routine.contextNotes ? { contextNotes: routine.contextNotes } : {}),
      ...(routine.dependencies.length ? { dependencies: routine.dependencies } : {}),
      ...(routine.delivery ? { delivery: routine.delivery } : {}),
    });
  }

  const grokBotReview: GrokBotReviewDraft = {
    botName: bot.name,
    ...(bot.exportedAt ? { exportedAt: bot.exportedAt } : {}),
    memories: reviewMemories,
    routines: reviewRoutines,
    apps: reviewApps,
    workspaceFiles: bot.workspaceFiles,
  };

  const ref = source.grokBot;
  const storedSource: ImportSource = ref?.origin === 'text'
    ? { ...source, grokBot: { origin: 'text', botIndex: ref.botIndex, botKey: ref.botKey } }
    : source;

  const indexedItems = items.map((item, sourceIndex) => ({ ...item, sourceIndex }));
  assertOwner();
  return {
    source: storedSource,
    items: indexedItems,
    grokBotReview,
    ...(bot.avatarBytes ? { avatarImageBase64: bot.avatarBytes.toString('base64') } : {}),
    fingerprint: await snapshotFingerprintAsync(indexedItems, assertOwner),
  };
}

export interface RenderedGrokBotReview {
  markdown: string;
  pendingMemories: number;
  pendingAutomations: number;
  pendingApps: number;
}

export function renderGrokBotReviewMarkdown(
  review: GrokBotReviewDraft,
  savedEntryIds: ReadonlySet<string>,
  importedDirectSummary: { personality: number; skills: number; memories: number; automations: number },
): RenderedGrokBotReview | undefined {
  const pendingMemories = review.memories.filter(item => !savedEntryIds.has(item.entryId));
  const pendingRoutines = review.routines.filter(item => !savedEntryIds.has(item.entryId));
  const pendingApps = review.apps.filter(item => !item.entryId || !savedEntryIds.has(item.entryId));

  if (!pendingMemories.length && !pendingRoutines.length && !pendingApps.length && !review.workspaceFiles.length) {
    return undefined;
  }

  const lines: string[] = [
    `# Grok Bot Migration Review — ${review.botName}`,
    '',
    'This file was generated when importing this Partner from Grok Bot. Items listed below were intentionally NOT written directly into Joko memory or automations so you and the user can filter stale facts and rebuild automations with accurate Joko context.',
    '',
    '## Already Imported Directly',
    `- Personality / instructions: ${importedDirectSummary.personality}`,
    `- Skills: ${importedDirectSummary.skills}`,
    `- Memories imported directly: ${importedDirectSummary.memories}`,
    `- Automations created directly (paused): ${importedDirectSummary.automations}`,
    '',
  ];

  if (pendingMemories.length) {
    const userFacts = pendingMemories.filter(item => item.role === 'user');
    const workMemories = pendingMemories.filter(item => item.role !== 'user');
    lines.push('## Memories Pending Review');
    lines.push('Review with the user before saving into Joko memory: drop outdated facts and rewrite anything tied to Grok Bot cloud paths or connectors.');
    lines.push('');
    if (userFacts.length) {
      lines.push('### About the User');
      for (const item of userFacts) {
        const tag = item.dependsOnGrokBot ? ' _(may depend on Grok Bot)_' : '';
        lines.push(`- ${item.content}${tag}`);
      }
      lines.push('');
    }
    if (workMemories.length) {
      lines.push('### Working Memories');
      for (const item of workMemories) {
        const prefix = item.topic ? `**${item.topic}**: ` : '';
        const tag = item.dependsOnGrokBot ? ' _(may depend on Grok Bot)_' : '';
        lines.push(`- ${prefix}${item.content}${tag}`);
      }
      lines.push('');
    }
  }

  if (pendingRoutines.length) {
    lines.push('## Automations Pending Context Adaptation');
    lines.push('Before recreating any routine in Joko, confirm with the user:');
    lines.push('1. Which local files, projects, Joko extensions, or MCP tools it should actually use.');
    lines.push('2. Whether results should come back to this Partner conversation or run silently in the background.');
    lines.push('3. That the original routine has been paused/turned off in Grok Bot to avoid duplicate runs.');
    lines.push('');
    for (const routine of pendingRoutines) {
      lines.push(`### ${routine.name}`);
      lines.push(`- **Original trigger**: ${routine.trigger}${routine.scheduleSummary ? ` · ${routine.scheduleSummary}` : ''}`);
      if (routine.timezone) lines.push(`- **Timezone**: ${routine.timezone}`);
      if (routine.active === false) lines.push('- **Original state**: paused');
      if (routine.dependencies?.length) lines.push(`- **Dependencies**: ${routine.dependencies.join(', ')}`);
      if (routine.delivery) lines.push(`- **Expected delivery**: ${routine.delivery}`);
      if (routine.contextNotes) lines.push(`- **Context notes**: ${routine.contextNotes}`);
      lines.push('');
      lines.push('```text');
      lines.push(routine.instruction);
      lines.push('```');
      lines.push('');
    }
  }

  if (pendingApps.length) {
    lines.push('## Original Grok Bot Connectors & Apps');
    lines.push('Logins and OAuth tokens are never exported from Grok Bot. Reconnect only the tools you still need in Joko Extensions or Settings:');
    lines.push('');
    for (const app of pendingApps) {
      const details = [app.reviewAddress ?? app.url, app.reviewAddress ? 'Review only; not imported automatically.' : undefined, app.notes].filter(Boolean).join(' — ');
      lines.push(`- **${app.name}**${details ? `: ${details}` : ''}`);
    }
    lines.push('');
  }

  if (review.workspaceFiles.length) {
    lines.push('## Original Workspace Files (Not Copied Automatically)');
    lines.push('The Grok Bot export archive listed these workspace files:');
    for (const file of review.workspaceFiles.slice(0, 50)) {
      lines.push(`- \`${file}\``);
    }
    if (review.workspaceFiles.length > 50) {
      lines.push(`- … (${review.workspaceFiles.length - 50} more)`);
    }
    lines.push('');
  }

  return {
    markdown: lines.join('\n'),
    pendingMemories: pendingMemories.length,
    pendingAutomations: pendingRoutines.length,
    pendingApps: pendingApps.length,
  };
}

export function buildGrokBotPostImportReviewPrompt(
  rendered: Pick<RenderedGrokBotReview, 'pendingMemories' | 'pendingAutomations' | 'pendingApps'>,
  options: { locale?: string; filename?: string } = {},
): string {
  const filename = options.filename || GROK_REVIEW_FILENAME;
  const isZh = Boolean(options.locale && /^zh\b/i.test(options.locale.trim()));
  if (isZh) {
    return [
      `我已从 Grok Bot 迁移至 Joko。你的待核对内容（${rendered.pendingMemories} 条记忆、${rendered.pendingAutomations} 项已暂停自动化${rendered.pendingApps ? `、${rendered.pendingApps} 个连接器说明` : ''}）已整理至工作区的 \`${filename}\`。`,
      '发送任意消息后，我们可以逐条筛选仍需保留的记忆，并根据你的本地工具与项目重新配置自动化任务（原 Grok Bot 任务不会被自动修改，启用新自动化前请先在 Grok Bot 中手动暂停旧任务）。',
    ].join('\n\n');
  }
  return [
    `Imported from Grok Bot into Joko. Pending items for review (${rendered.pendingMemories} memories, ${rendered.pendingAutomations} paused automations${rendered.pendingApps ? `, ${rendered.pendingApps} connectors` : ''}) have been saved to \`${filename}\` in your Partner workspace.`,
    'Reply whenever you are ready to filter which memories to keep and adapt any routines to your local Joko tools and projects (nothing in Grok Bot was modified automatically; pause any active Grok Bot routines before enabling replacements here).',
  ].join('\n\n');
}
