import { describe, expect, it } from 'vitest';
import {
  GROK_REVIEW_FILENAME,
  buildGrokBotPostImportReviewPrompt,
  getGrokBotExportPrompt,
  parseGrokBotExportFromText,
  renderGrokBotReviewMarkdown,
  sanitizeGrokBotText,
} from './grok-bot.js';

describe('Grok Bot Partner export parser, token sanitization, and review markdown', () => {
  it('redacts embedded bearer tokens and API keys while preserving ordinary configuration prose', () => {
    const raw = 'Connect via Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890 and key sk-proj_1234567890abcdefghij';
    const sanitized = sanitizeGrokBotText(raw);
    expect(sanitized).not.toContain('sk-proj_1234567890abcdefghij');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(getGrokBotExportPrompt('zh-CN')).toContain('Joko');
    expect(getGrokBotExportPrompt('en')).toContain('joko-grok-bot-export');
  });

  it('parses fenced joko-grok-bot-export JSON, converts routines to paused review items, and renders migration review markdown', async () => {
    const payload = [
      'Here is your export:',
      '```json',
      JSON.stringify({
        format: 'joko-grok-bot-export',
        version: 1,
        bots: [
          {
            name: 'Atlas Assistant',
            persona: 'Concise engineering research partner.',
            instructions: 'Prefer verified primary sources.',
            memories: [
              { kind: 'profile', topic: 'Stack', content: 'Uses TypeScript and Rust.' },
            ],
            routines: [
              {
                name: 'Morning Digest',
                trigger: 'daily',
                schedule: '0 8 * * *',
                timezone: 'UTC',
                active: true,
                instruction: 'Summarize open engineering issues.',
              },
            ],
            apps: [
              { name: 'GitHub', url: 'https://github.com', notes: 'Read-only PR checks' },
            ],
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = await parseGrokBotExportFromText(payload);
    expect(parsed.bots).toHaveLength(1);
    const bot = parsed.bots[0]!;
    expect(bot.name).toBe('Atlas Assistant');
    expect(bot.memories).toHaveLength(1);
    expect(bot.routines).toHaveLength(1);

    const review = renderGrokBotReviewMarkdown(
      {
        botName: bot.name,
        memories: bot.memories.map((m, idx) => ({ ...m, entryId: `mem-${idx}` })),
        routines: bot.routines.map((r, idx) => ({ ...r, entryId: `rt-${idx}` })),
        apps: bot.apps.map((a, idx) => ({ ...a, entryId: `app-${idx}` })),
        workspaceFiles: ['notes/roadmap.md'],
      },
      new Set(),
      { personality: 1, skills: 0, memories: 0, automations: 0 },
    );
    expect(review).toBeDefined();
    expect(review!.pendingMemories).toBe(1);
    expect(review!.pendingAutomations).toBe(1);
    expect(review!.pendingApps).toBe(1);
    expect(review!.markdown).toContain('Morning Digest');
    expect(review!.markdown).toContain('Uses TypeScript and Rust.');

    const prompt = buildGrokBotPostImportReviewPrompt(review!, { locale: 'en' });
    expect(prompt).toContain(GROK_REVIEW_FILENAME);
    expect(prompt).toContain('1 memories, 1 paused automations, 1 connectors');
  });
});
