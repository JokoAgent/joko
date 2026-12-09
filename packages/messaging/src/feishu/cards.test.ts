import { describe, expect, it } from 'vitest';
import { buildFeishuMarkdownCard, FEISHU_CARD_REQUEST_MAXIMUM_BYTES, spaceReplyEmphasis } from './cards.js';

describe('Feishu Markdown replies', () => {
  it('preserves fenced code and task image captions while fitting serialized Unicode text', () => {
    const card = buildFeishuMarkdownCard('`inline`\n```ts\nconst exact = `source`;\n```\n' + '😀中文\\"'.repeat(20000), [{ key: 'actual-image-key', alt: 'diagram.png' }]);
    const json = JSON.stringify(card);
    expect(Buffer.byteLength(JSON.stringify({ content: json }))).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAXIMUM_BYTES);
    expect(json).toContain('const exact = `source`;'); expect(json).toContain('actual-image-key'); expect(json).toContain('diagram.png');
    expect(json).not.toContain('`inline`'); expect(json).toContain('[Response truncated]');
    expect(json).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[cdef][0-9a-f]{2})/iu);
  });
  it('does not invent a blank text result for a real image-only answer', () => {
    expect(buildFeishuMarkdownCard('', [{ key: 'owned-image', alt: 'result.png' }])).toMatchObject({ schema: '2.0',
      body: { elements: [{ tag: 'img', img_key: 'owned-image', alt: { content: 'result.png' } }] } });
  });
  it('spaces paired emphasis adjacent to CJK punctuation while keeping code, URLs, and unpaired markers intact', () => {
    expect(spaceReplyEmphasis('请看**「重点」**内容与***（核心）***结论')).toBe('请看 **「重点」** 内容与 ***（核心）*** 结论');
    expect(spaceReplyEmphasis('中文_强调_说明与 foo_bar_baz 变量')).toBe('中文 _强调_ 说明与 foo_bar_baz 变量');
    expect(spaceReplyEmphasis('代码 `a**「不改」**b` 与 https://example.com/a_b_c 保持不变')).toBe(
      '代码 `a**「不改」**b` 与 https://example.com/a_b_c 保持不变'
    );
    expect(spaceReplyEmphasis('```md\n请看**「代码块内不改」**内容\n```')).toBe('```md\n请看**「代码块内不改」**内容\n```');
    expect(spaceReplyEmphasis('未配对**「引号不插空格')).toBe('未配对**「引号不插空格');
    const card = buildFeishuMarkdownCard('请看**「重点」**内容，代码 `x**「原样」**y`') as {
      body: { elements: Array<{ content: string }> };
    };
    expect(card.body.elements[0]?.content).toBe('请看 **「重点」** 内容，代码 x**「原样」**y');
  });
});
