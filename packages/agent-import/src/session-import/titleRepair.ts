import type { NormalizedMessage } from './types.js';

const SYSTEM_REMINDER_RE = /<system-reminder[\s\S]*?<\/system-reminder>/gi;
const RAW_TIMESTAMP_TITLE_RE = /^\d{4}[-/]\d{2}[-/]\d{2}(?:[T\s_]\d{2}[:.-]\d{2}(?:[:.-]\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const GENERIC_TITLES = new Set([
  '',
  'untitled',
  'new chat',
  'new session',
  'new conversation',
  'claude',
  'claude code',
  'codex',
  'codex session',
  'pi',
  'pi session',
  'session',
  'conversation',
]);

export function isRawTimestampTitle(title: string): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && RAW_TIMESTAMP_TITLE_RE.test(trimmed);
}

export function isPoisonedSessionTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (/<system-reminder/i.test(trimmed)) return true;
  if (/^<(?:command-name|local-command|user_query|USER_REQUEST)\b/i.test(trimmed)) return true;
  return isRawTimestampTitle(trimmed);
}

export function isGenericSessionTitle(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  if (GENERIC_TITLES.has(normalized)) return true;
  return isPoisonedSessionTitle(title);
}

export function sanitizeImportedSessionTitle(raw: string, fallback = 'Imported Session'): string {
  const cleaned = raw
    .replace(SYSTEM_REMINDER_RE, ' ')
    .replace(/<\/?(?:command-name|user_query|USER_REQUEST|task)[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || isPoisonedSessionTitle(cleaned)) {
    return fallback;
  }
  return cleaned.length > 120 ? `${cleaned.slice(0, 119).trimEnd()}…` : cleaned;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') parts.push(rec.text);
        else if (typeof rec.content === 'string') parts.push(rec.content);
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
  }
  return '';
}

export function repairImportedSessionTitle(
  currentTitle: string,
  messages: readonly Pick<NormalizedMessage, 'role' | 'content'>[],
  fallback = 'Imported Session',
): string {
  if (!isPoisonedSessionTitle(currentTitle) && currentTitle.trim().length > 0) {
    return sanitizeImportedSessionTitle(currentTitle, fallback);
  }
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const candidate = sanitizeImportedSessionTitle(extractTextFromContent(message.content), '');
    if (candidate.length > 0 && !isGenericSessionTitle(candidate)) {
      return candidate;
    }
  }
  return fallback;
}
