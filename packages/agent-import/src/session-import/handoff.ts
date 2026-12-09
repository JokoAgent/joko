import type { NormalizedMessage } from './types.js';

export const HANDOFF_MAX_CHARS = 32_000;
export const HANDOFF_RECENT_BUDGET_CHARS = 24_000;

export interface BuildSessionHandoffOptions {
  readonly sourceLabel: string;
  readonly title?: string;
  readonly cwd?: string | null;
  readonly maxChars?: number;
  readonly recentBudgetChars?: number;
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const lines: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim()) lines.push(part.trim());
        continue;
      }
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const rec = part as Record<string, unknown>;
      const type = typeof rec.type === 'string' ? rec.type : '';
      if (type === 'thinking' || type === 'redacted_thinking') continue;
      if (typeof rec.text === 'string' && rec.text.trim()) {
        lines.push(rec.text.trim());
      } else if (type === 'tool_use' || type === 'toolCall' || type === 'function_call') {
        const name = typeof rec.name === 'string' ? rec.name : 'tool';
        lines.push(`[Tool call: ${name}]`);
      } else if (type === 'tool_result' || type === 'toolResult') {
        const out = typeof rec.content === 'string' ? rec.content.slice(0, 600) : '';
        lines.push(out ? `[Tool result: ${out.trim()}]` : '[Tool result]');
      }
    }
    return lines.join('\n').trim();
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.input !== undefined) {
      return `[Tool call: ${rec.name}]`;
    }
    if (typeof rec.text === 'string') return rec.text.trim();
    if (typeof rec.output === 'string') return rec.output.slice(0, 600).trim();
  }
  return '';
}

function formatEntry(msg: NormalizedMessage): string | null {
  if (msg.role === 'thinking') return null;
  const text = stringifyContent(msg.content);
  if (!text) return null;
  const tag =
    msg.role === 'user'
      ? 'User'
      : msg.role === 'assistant'
        ? 'Assistant'
        : msg.role === 'tool_use'
          ? 'Tool Call'
          : 'Tool Result';
  const clipped = text.length > 2_400 ? `${text.slice(0, 2_399)}…` : text;
  return `### ${tag}\n${clipped}`;
}

export function buildSessionHandoffContext(
  messages: readonly NormalizedMessage[],
  options: BuildSessionHandoffOptions,
): string {
  const maxChars = Math.max(2_000, Math.trunc(options.maxChars ?? HANDOFF_MAX_CHARS));
  const recentBudget = Math.min(
    maxChars - 512,
    Math.max(1_000, Math.trunc(options.recentBudgetChars ?? HANDOFF_RECENT_BUDGET_CHARS)),
  );

  const formatted: string[] = [];
  for (const msg of messages) {
    const entry = formatEntry(msg);
    if (entry !== null) formatted.push(entry);
  }

  const headerLines = [
    '[Session handoff · internal context]',
    `Imported from ${options.sourceLabel}${options.title ? ` ("${options.title}")` : ''}.`,
    ...(options.cwd ? [`Original workspace: ${options.cwd}`] : []),
    'Continue naturally from the prior transcript below without repeating completed work.',
    '',
  ];
  const header = headerLines.join('\n');
  if (formatted.length === 0) {
    return header.trim();
  }

  // Pick recent tail within recentBudget
  const tail: string[] = [];
  let tailChars = 0;
  let tailStartIndex = formatted.length;
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const entry = formatted[i]!;
    const cost = entry.length + 2;
    if (tail.length > 0 && tailChars + cost > recentBudget) break;
    tail.unshift(entry);
    tailChars += cost;
    tailStartIndex = i;
  }

  const remainingBudget = Math.max(0, maxChars - header.length - tailChars - 80);
  const head: string[] = [];
  let headChars = 0;
  let headEndIndex = 0;
  for (let i = 0; i < tailStartIndex; i += 1) {
    const entry = formatted[i]!;
    const cost = entry.length + 2;
    if (headChars + cost > remainingBudget) break;
    head.push(entry);
    headChars += cost;
    headEndIndex = i + 1;
  }

  const omitted = Math.max(0, tailStartIndex - headEndIndex);
  const sections: string[] = [header];
  if (head.length > 0) {
    sections.push(head.join('\n\n'));
  }
  if (omitted > 0) {
    sections.push(`\n[… ${omitted} earlier message(s) omitted for context budget …]\n`);
  }
  sections.push(tail.join('\n\n'));

  const combined = sections.join('\n').trim();
  return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars - 1)}…`;
}
