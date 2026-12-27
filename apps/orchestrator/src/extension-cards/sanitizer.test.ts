/**
 * sanitizer.test.ts — 插件聊天卡片 HTML 净化器单测(纯函数,无 Electron)。
 * 覆盖:脚本/事件属性/危险 URL 剥除、joko-media 图片放行、CSS url/@import
 * 过滤、未知标签拆壳、raw-text 标签连内容丢弃、文本转义、体积上限、畸形
 * 输入不抛异常且输出平衡闭合。
 */

import { describe, expect, it } from 'vitest';

import { sanitizeExtensionCardHtml } from './sanitizer.js';
import { EXTENSION_CARD_HTML_MAX_BYTES } from './protocol.js';
import { readExtensionCardForm, readExtensionCardModelPickers } from '@joko/contracts';

const HASH = 'a'.repeat(64);
const GOOD_IMG = `joko-media://blobs/${HASH}.png`;

it.each(["script", "textarea", "title", "xmp", "noscript", "noembed", "noframes", "iframe"])(
  "keeps raw text inside a slash-terminated %s inert", name => {
    const start = `<p>Before</p><${name} /><button data-joko-action="hidden">Hidden</button>`;
    expect(ok(start)).toBe("<p>Before</p>");
    expect(ok(start + `</${name} ><button data-joko-action="visible">After</button>`))
      .toBe('<p>Before</p><button data-joko-action="visible" type="button">After</button>');
  }
);

it("does not recover ambiguous CSS in live cards or join tokens across removed keyframes", () => {
  const result = sanitizeExtensionCardHtml('<style>.a{color:red;content:"<b>"}</style><p style="animation:show 1s">Live</p>');
  expect(result).toMatchObject({ ok: true, html: "<p>Live</p>" });
  expect(result).not.toHaveProperty("animatedHtml");
  expect(ok("<style>.left@keyframes show{to{opacity:1}}right{color:blue}</style><p>Live</p>"))
    .toContain(".left right{color:blue}");
  expect(ok("<style>.a{color:red}</style")).toBe("<style>.a{color:red}</style>");
  expect(ok("<svg/><div>After</div>")).toBe("<div>After</div>");
});

it("preserves valid review declarations on their supported elements", () => {
  const html = ok('<div data-joko-pr-status="acme/app#12"></div><span data-joko-pr-open-only="acme/app#13"></span>' +
    '<button data-joko-action="review" data-joko-pr-merge-ready="acme/app#14">Review</button>' +
    '<p data-joko-pr-status="acme/app#15">Skipped</p><div data-joko-pr-status="acme/app#0"></div>' +
    '<button data-joko-task-archive="https://user@gitlab.com/acme/app/-/merge_requests/3">Skipped</button>');
  expect(html).toContain('data-joko-pr-status="acme/app#12"');
  expect(html).toContain('data-joko-pr-open-only="acme/app#13"');
  expect(html).toContain('data-joko-pr-merge-ready="acme/app#14"');
  expect(html).not.toMatch(/acme\/app#(?:15|0)|data-joko-task-archive/u);
});

function ok(html: string): string {
  const r = sanitizeExtensionCardHtml(html);
  expect(r.ok).toBe(true);
  return r.ok ? r.html : '';
}

describe('sanitizeExtensionCardHtml', () => {
  it('retains a bounded model selection and its reset only on the declaring button', () => {
    const current = { backendId: 'native', providerId: 'work', modelId: 'review', effort: 'high', fastMode: 'ultrafast' };
    const attrs = `data-joko-model-select='${JSON.stringify(current)}' data-joko-model-clear-action="pr:inherit" data-joko-model-clear-label="Follow task"`;
    const html = ok(`<button data-joko-action="pr:model" ${attrs}>Choose</button><button data-joko-action="disabled" disabled ${attrs}>Disabled</button><div data-joko-action="plain" ${attrs}>Text</div>`);
    const expected = { actionId: 'pr:model', current, clearAction: { id: 'pr:inherit', label: 'Follow task' } };
    expect([...readExtensionCardModelPickers(html).values()]).toEqual([expected]);
    expect([...readExtensionCardModelPickers(ok(html)).values()]).toEqual([expected]);
    const malformed = ok('<button data-joko-action="pick" data-joko-model-select=\'{"credential":"private"}\' data-joko-model-clear-action="any" data-joko-model-clear-label="">Choose</button>');
    expect(malformed).not.toContain('private'); expect([...readExtensionCardModelPickers(malformed).values()]).toEqual([{ actionId: 'pick' }]);
    const collision = ok('<button data-joko-action="pick" data-joko-model-select="" data-joko-model-clear-action="pick" data-joko-model-clear-label="Clear" data-joko-prompt="Text" data-joko-submit="true">Choose</button>');
    expect(collision).not.toMatch(/data-joko-(model-clear|prompt|submit)/u);
    expect([...readExtensionCardModelPickers(collision).values()]).toEqual([{ actionId: 'pick' }]);
  });
  it('permits inert form declarations without enabling native forms, scripts or navigation', () => {
    const fields = [{ name: 'body', label: 'Message', value: '<script>"&', multiline: true }];
    const encoded = JSON.stringify(fields).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const html = ok(`<div data-joko-form="${encoded}" onclick="bad()">Preview</div><button data-joko-action="save" data-joko-submit="true" formaction="https://example.test">Save</button><input value="secret"><script>bad()</script>`);
    expect(readExtensionCardForm(html)).toEqual(fields);
    expect(html).toContain('data-joko-submit="true"');
    expect(html).not.toMatch(/onclick|formaction|<input|<script/);
    expect(ok('<div data-joko-form="bad">Preview</div>')).not.toContain('data-joko-form');
  });
  it('保留白名单结构与文本', () => {
    const out = ok('<div><p>你好 <strong>世界</strong></p></div>');
    expect(out).toBe('<div><p>你好 <strong>世界</strong></p></div>');
  });

  it('<script> 连内容整体剥除', () => {
    const out = ok('<div>前</div><script>alert(1)</script><div>后</div>');
    expect(out).toBe('<div>前</div><div>后</div>');
    expect(out).not.toContain('alert');
  });

  it('on* 事件属性剥除', () => {
    const out = ok('<div onclick="evil()" style="color:red">x</div>');
    expect(out).not.toContain('onclick');
    expect(out).toContain('style="color:red"');
  });

  it('img:joko-media 地址放行,其它地址整元素丢弃', () => {
    expect(ok(`<img src="${GOOD_IMG}" alt="猫">`)).toBe(
      `<img src="${GOOD_IMG}" alt="猫"/>`,
    );
    const bad = sanitizeExtensionCardHtml('<img src="https://evil.com/a.png">');
    expect(bad.ok).toBe(false); // 只剩空输出 → empty-after-sanitize
    const mixed = ok(`<p>t</p><img src="javascript:alert(1)">`);
    expect(mixed).toBe('<p>t</p>');
  });

  it('img 尺寸属性仅收纯数字', () => {
    const out = ok(`<img src="${GOOD_IMG}" width="400" height="30%">`);
    expect(out).toContain('width="400"');
    expect(out).not.toContain('height');
  });

  it('style 属性:外链 url 替换为 none,joko-media url 放行', () => {
    const out = ok(
      `<div style="background:url(https://evil.com/x.png);color:blue">x</div>` +
        `<div style="background:url('${GOOD_IMG}')">y</div>`,
    );
    expect(out).not.toContain('evil.com');
    expect(out).toContain('background:none');
    expect(out).toContain(`url(&quot;${GOOD_IMG}&quot;)`);
  });

  it('<style> 块:@import 整段拒,url 过滤同 style 属性', () => {
    const out = ok('<style>@import "https://e.com/a.css"; .a{color:red}</style><p>x</p>');
    expect(out).not.toContain('@import');
    expect(out).toBe('<p>x</p>');
    const out2 = ok(`<style>.a{background:url(https://e.com/x.png)}</style><p>x</p>`);
    expect(out2).toContain('background:none');
  });

  it('仅通过普通 url() 装载媒体仓图片', () => {
    const markup = ok(`<style>.icon{background-image:url("${GOOD_IMG}")}</style><p>图标</p>`);
    expect(markup).toContain(`background-image:url("${GOOD_IMG}")`);
    for (const name of ['image-set', '-webkit-image-set']) {
      expect(ok(`<style>.icon{background-image:${name}(url("${GOOD_IMG}") 1x)}</style><p>图标</p>`)).toBe('<p>图标</p>');
    }
  });

  it('未知标签拆壳留子(<article> 丢壳留文字)', () => {
    const out = ok('<article><marquee>点我</marquee></article>');
    expect(out).toBe('点我');
  });

  it('raw-text 危险标签连内容丢弃(iframe/svg/textarea)', () => {
    expect(ok('<p>a</p><iframe src="https://e.com"></iframe>')).toBe('<p>a</p>');
    expect(ok('<p>a</p><svg><script>1</script></svg>')).toBe('<p>a</p>');
    expect(ok('<p>a</p><textarea><img src=x onerror=1></textarea>')).toBe('<p>a</p>');
  });

  it('注释 / CDATA / doctype 丢弃', () => {
    expect(ok('<!doctype html><!-- 注释 --><p>x</p>')).toBe('<p>x</p>');
  });

  it('文本转义:裸 < > & 不会形成新标签', () => {
    const out = ok('<p>1 < 2 && 3 > 2</p>');
    expect(out).toBe('<p>1 &lt; 2 &amp;&amp; 3 &gt; 2</p>');
  });

  it('畸形输入不抛异常且输出平衡闭合', () => {
    const out = ok('<div><p>未闭合<span>嵌套错</div>');
    expect(out).toBe('<div><p>未闭合<span>嵌套错</span></p></div>');
    expect(() => sanitizeExtensionCardHtml('<<<><//>< p <div')).not.toThrow();
  });

  it('preserves escaped mail text without turning encoded markup into elements', () => {
    const html = '<p>Dash &lt;self@example.test&gt; &amp; &quot;team&quot; &#39; &#x1F600; &amp;lt;script&amp;gt;</p>';
    expect(ok(html)).toBe(html);
    expect(ok(ok(html))).toBe(html);
    const encodedAttack = '<p>&lt;img src=x onerror=alert(1)&gt; &#60;script&#62;bad()&#60;/script&#62;</p>';
    expect(ok(encodedAttack)).toBe(encodedAttack);
    expect(ok(encodedAttack)).not.toMatch(/<img|<script/);
  });

  it('plaintext 吞掉余下输入', () => {
    const out = ok('<p>前</p><plaintext><script>x</script>');
    expect(out).toBe('<p>前</p>');
  });

  it('超过体积上限整条拒', () => {
    const big = `<p>${'x'.repeat(EXTENSION_CARD_HTML_MAX_BYTES)}</p>`;
    const r = sanitizeExtensionCardHtml(big);
    expect(r).toEqual({ ok: false, reason: 'oversize' });
  });

  it('空输入与净化后为空都拒', () => {
    expect(sanitizeExtensionCardHtml('   ').ok).toBe(false);
    expect(sanitizeExtensionCardHtml('<script>x</script>').ok).toBe(false);
  });
});

describe('插件生成卡片的排版守卫(净化器与 builtin 供片不漂移)', () => {
  it('过程卡与终版卡的标签/样式全量存活', () => {
    const progress =
      '<div style="height:290px;box-sizing:border-box;padding-top:8px;font-family:system-ui;' +
      'background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff));' +
      'color:var(--msg-tool-card-text,var(--text-primary,#1a1a1a))">' +
      '<div style="margin:0 0 8px;padding:0 12px;font-size:12px;line-height:16px;' +
      'color:var(--text-secondary,#6b6b66);text-align:center;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis">「一只猫」</div>' +
      '<div style="height:258px;border-radius:10px;' +
      'background:linear-gradient(135deg,var(--surface-chip,#eeeeec),' +
      'var(--surface,#f7f7f5) 55%,var(--surface-chip,#eeeeec));' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px">' +
      '<div style="font-size:26px;line-height:1">🎨</div>' +
      '<div style="font-size:12px;color:var(--text-secondary,#6b6b66);font-weight:500">正在起草</div>' +
      '<div style="font-size:10px;color:var(--text-tertiary,#9a9a94)">通常 10–30 秒</div>' +
      '</div></div>';
    const p = sanitizeExtensionCardHtml(progress);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.html).toContain('background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff))');
      expect(p.html).toContain('linear-gradient(135deg,var(--surface-chip,#eeeeec)');
      expect(p.html).toContain('display:flex');
      expect(p.html).toContain('text-align:center');
      expect(p.html).toContain('🎨');
      expect(p.html).toContain('「一只猫」');
    }

    const result =
      '<div style="font-family:system-ui;background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff));' +
      'color:var(--msg-tool-card-text,var(--text-primary,#1a1a1a))">' +
      `<img src="${GOOD_IMG}" style="display:block;width:100%;height:auto">` +
      '<div style="padding:8px 12px 10px">' +
      '<div style="font-size:12px;color:var(--text-secondary,#6b6b66);text-align:center;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis">「一只猫」</div>' +
      '<div style="margin-top:3px;font-size:10px;color:var(--text-tertiary,#9a9a94);text-align:center">Image result · GPT Image 2</div>' +
      '</div></div>';
    const r = sanitizeExtensionCardHtml(result);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.html).toContain(`src="${GOOD_IMG}"`);
      expect(r.html).toContain('height:auto');
      expect(r.html).toContain('background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff))');
      expect(r.html).toContain('text-align:center');
      expect(r.html).toContain('Image result · GPT Image 2');
    }
  });
});

describe('CSS 动画剥除(历史卡纯静态,主机代码强制)', () => {
  it('@keyframes 块与 animation 声明剥除,transition 保留', () => {
    const out = ok(
      '<style>@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}} ' +
        '.a{animation:spin 1s infinite;color:red;transition:opacity .2s}</style><p>x</p>',
    );
    expect(out).not.toContain('@keyframes');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
    expect(out).toContain('transition:opacity .2s');

    const inline = ok('<div style="animation:pulse 2s infinite;color:blue">x</div>');
    expect(inline).not.toContain('animation');
    expect(inline).toContain('color:blue');
  });

  it('删除嵌套规则后的动画声明，保留其余静态样式', () => {
    const out = ok('<style>.a{& span{color:navy}animation:pulse 1s;color:red;transition:opacity .2s}</style><p>内容</p>');
    expect(out).toContain('& span{color:navy}');
    expect(out).toContain('color:red;transition:opacity .2s');
    expect(out).not.toContain('animation:');
  });
});

describe('CSS 动画剥除的绕过手法封堵(注释间隔 / ident 转义 / 厂商前缀)', () => {
  it('注释间隔(/**/animation:)骗不过剥除:注释先剥,动画照掐', () => {
    const out = ok('<div style="color:red;/**/animation:spin 1s infinite">x</div>');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
    const block = ok('<style>.a{/**/animation:spin 1s infinite;color:red}</style><p>x</p>');
    expect(block).not.toContain('animation');
  });

  it('CSS ident 转义(anim\\61tion / @\\6b eyframes)fail-closed:整段 CSS 拒收', () => {
    const inline = ok('<div style="color:red;anim\\61tion:spin 1s infinite">x</div>');
    expect(inline).not.toContain('61tion');
    expect(inline).not.toContain('style='); // 整个 style 属性被拒
    const block = ok('<style>@\\6b eyframes spin{to{transform:rotate(1turn)}}</style><p>x</p>');
    expect(block).not.toContain('eyframes');
    expect(block).toBe('<p>x</p>'); // 整个 <style> 块被拒
  });

  it('-webkit-animation 厂商前缀同样剥除', () => {
    const out = ok('<div style="-webkit-animation:spin 1s infinite;color:red">x</div>');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
  });
});

describe('animatedHtml(插件自绘动画的白名单校验)', () => {
  const ANIMATED =
    '<style>@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}</style>' +
    '<div style="animation:bob 1.6s ease-in-out infinite;color:red">x</div>';

  it('keyframes 只动 transform/opacity → 出 animatedHtml(保留动画),html 为静态版', () => {
    const r = sanitizeExtensionCardHtml(ANIMATED);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeDefined();
      expect(r.animatedHtml).toContain('@keyframes bob');
      expect(r.animatedHtml).toContain('animation:bob');
      expect(r.html).not.toContain('@keyframes');
      expect(r.html).not.toContain('animation');
      expect(r.html).toContain('color:red');
    }
  });

  it('keyframes 动了白名单外属性(如 width)→ 无 animatedHtml,整卡回退静态', () => {
    const bad =
      '<style>@keyframes grow{from{width:0}to{width:100px}}</style>' +
      '<div style="animation:grow 1s infinite">x</div>';
    const r = sanitizeExtensionCardHtml(bad);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeUndefined();
      expect(r.html).not.toContain('animation');
    }
  });

  it('CSS 出现 !important → 无 animatedHtml(会顶掉宿主 reduced-motion 停播门控)', () => {
    const r = sanitizeExtensionCardHtml(
      '<style>@keyframes f{from{opacity:0}to{opacity:1}}</style>' +
        '<div style="animation:f 1s infinite !important">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeUndefined();
      expect(r.html).not.toContain('animation');
    }
  });

  it('keyframes 体内出现引号(字符串可造花括号边界混淆)→ 无 animatedHtml', () => {
    const r = sanitizeExtensionCardHtml(
      "<style>@keyframes f{from{opacity:0}to{opacity:1;--x:'}'}}</style>" +
        '<div style="animation:f 1s infinite">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
  });

  it('keyframes 字符串名(名字位引号)→ 违规,无 animatedHtml(含块扫描失配的构造)', () => {
    // 带花括号的字符串名:块匹配正则失配,由"名字位引号 + 计数守卫"双层接住。
    const r = sanitizeExtensionCardHtml(
      '<style>@keyframes "a{" {from{margin-left:0}to{margin-left:200px}}</style>' +
        '<div style=\'animation-name:"a{";animation-duration:1s\'>x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
    // 不带花括号的字符串名:块能正常匹配,仍按"名字位出现引号"显式作废。
    const r2 = sanitizeExtensionCardHtml(
      '<style>@keyframes "spin" {from{opacity:0}to{opacity:1}}</style>' +
        '<div style=\'animation:"spin" 1s infinite\'>x</div>',
    );
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.animatedHtml).toBeUndefined();
  });

  it('源码无动画 → 无 animatedHtml(不做第二遍重建)', () => {
    const r = sanitizeExtensionCardHtml('<p>静态内容</p>');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
  });

  it('animatedHtml 同样吃全套净化(脚本/外链照剥)', () => {
    const r = sanitizeExtensionCardHtml(
      '<style>@keyframes f{from{opacity:0}to{opacity:1}}</style>' +
        '<script>evil()</script><div style="animation:f 1s;background:url(https://e.com/x.png)">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.animatedHtml) {
      expect(r.animatedHtml).not.toContain('script');
      expect(r.animatedHtml).not.toContain('evil.com');
      expect(r.animatedHtml).toContain('background:none');
    }
  });
});

describe('sanitizeExtensionCardHtml · 交互卡按钮(v2,data-joko-action)', () => {
  it('button + 合法 data-joko-action 保留,type 强制 button', () => {
    const out = ok('<button data-joko-action="U1">放大</button>');
    expect(out).toContain('data-joko-action="U1"');
    expect(out).toContain('type="button"');
    expect(out).toContain('放大');
  });

  it('放行含 :: 的真实 mivo customId', () => {
    const cid = 'MJ::JOB::upsample::1::0f3a2b1c-4d5e-6f70-8a9b-0c1d2e3f4a5b';
    const out = ok(`<button data-joko-action="${cid}">U1</button>`);
    expect(out).toContain(`data-joko-action="${cid}"`);
  });

  it('data-joko-action 可挂在非 button 元素(div/span)', () => {
    const out = ok('<div data-joko-action="reroll">重绘</div>');
    expect(out).toContain('data-joko-action="reroll"');
  });

  it('非法 action 值(空/超长/带空格或引号/中文)只丢该属性,元素与文字保留', () => {
    for (const bad of ['has space', 'x'.repeat(129), '中文', 'a"b']) {
      const out = ok(`<button data-joko-action="${bad.replace(/"/g, '&quot;')}">点</button>`);
      expect(out, bad).not.toContain('data-joko-action');
      // button 壳与文字仍在(只是点不动)。
      expect(out, bad).toContain('点');
      expect(out, bad).toContain('type="button"');
    }
  });

  it('button 的 disabled 保留、aria-label 保留;其它属性(onclick/id/class)一律剥', () => {
    const out = ok('<button data-joko-action="U1" disabled aria-label="放大第一张" onclick="x()" id="b" class="c">U1</button>');
    expect(out).toContain('disabled');
    expect(out).toContain('aria-label="放大第一张"');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('id=');
    expect(out).not.toContain('class=');
  });

  it('普通 data-* 属性仍被剥(只放行 data-joko-action)', () => {
    const out = ok('<div data-foo="bar" data-joko-action="ok">x</div>');
    expect(out).toContain('data-joko-action="ok"');
    expect(out).not.toContain('data-foo');
  });

  it('img 的 data-joko-model:合法 GLB 总仓地址保留,非法值只丢属性', () => {
    const img = `joko-media://blobs/${'a'.repeat(64)}.png`;
    const glb = `joko-media://blobs/${'b'.repeat(64)}.glb`;
    const out = ok(`<img src="${img}" data-joko-model="${glb}">`);
    expect(out).toContain(`data-joko-model="${glb}"`);
    // 非法:外链 / 非 glb 后缀 / 指纹不合形 —— 属性丢,img 本体保留。
    for (const bad of ['https://evil.com/x.glb', `joko-media://blobs/${'c'.repeat(64)}.png`, 'joko-media://blobs/short.glb']) {
      const o = ok(`<img src="${img}" data-joko-model="${bad}">`);
      expect(o, bad).not.toContain('data-joko-model');
      expect(o, bad).toContain(`src="${img}"`);
    }
  });

  it('data-joko-prompt(输入类动作声明)随合法 action 保留,占位文案转义', () => {
    const out = ok('<button data-joko-action="imgPrompt-1" data-joko-prompt="想怎么改?<输入>">改写</button>');
    expect(out).toContain('data-joko-prompt="想怎么改?&lt;输入&gt;"');
    // 空串占位也保留(presence 即声明)。
    const empty = ok('<button data-joko-action="p1" data-joko-prompt="">改写</button>');
    expect(empty).toContain('data-joko-prompt=""');
  });

  it('data-joko-prompt 无合法 action 时被剥;占位超 128 字整属性丢', () => {
    const noAction = ok('<button data-joko-prompt="占位">点</button>');
    expect(noAction).not.toContain('data-joko-prompt');
    const oversize = ok(`<button data-joko-action="p1" data-joko-prompt="${'长'.repeat(129)}">点</button>`);
    expect(oversize).not.toContain('data-joko-prompt');
    expect(oversize).toContain('data-joko-action="p1"');
  });
});

describe('sanitizeExtensionCardHtml · 卡内音频播放器插槽(data-joko-audio)', () => {
  const mp3 = `joko-media://blobs/${'d'.repeat(64)}.mp3`;

  it('div 上的合法总仓音频地址保留;duration 数值合形随行', () => {
    const out = ok(`<div data-joko-audio="${mp3}" data-joko-audio-duration="176.5">占位</div>`);
    expect(out).toContain(`data-joko-audio="${mp3}"`);
    expect(out).toContain('data-joko-audio-duration="176.5"');
  });

  it('非法地址只丢属性(div 与子树保留);非 div 元素不放行', () => {
    for (const bad of [
      'https://evil.com/x.mp3',
      `joko-media://blobs/${'e'.repeat(64)}.glb`,
      'joko-media://blobs/short.mp3',
      `untrusted-audio://local/?path=x`,
    ]) {
      const o = ok(`<div data-joko-audio="${bad}">文字</div>`);
      expect(o, bad).not.toContain('data-joko-audio');
      expect(o, bad).toContain('文字');
    }
    const span = ok(`<span data-joko-audio="${mp3}">x</span>`);
    expect(span).not.toContain('data-joko-audio');
  });

  it('duration 不合形(负数/超长/非数字)只丢 duration,插槽保留', () => {
    for (const bad of ['-3', '1e5', '123456', 'abc']) {
      const o = ok(`<div data-joko-audio="${mp3}" data-joko-audio-duration="${bad}">x</div>`);
      expect(o, bad).toContain('data-joko-audio=');
      expect(o, bad).not.toContain('data-joko-audio-duration');
    }
  });

  it('音频插槽上的 data-joko-action 被忽略(插槽由宿主整体接管)', () => {
    const out = ok(`<div data-joko-audio="${mp3}" data-joko-action="U1">x</div>`);
    expect(out).toContain('data-joko-audio=');
    expect(out).not.toContain('data-joko-action');
  });
});

describe('sanitizeExtensionCardHtml · 卡内外链声明(v3,data-joko-link)', () => {
  it('<a href> 转写为 data-joko-link,真实 href 永不落地', () => {
    const out = ok('<a href="https://example.com/x?a=1&b=2">官网</a>');
    expect(out).toBe('<a data-joko-link="https://example.com/x?a=1&amp;b=2">官网</a>');
    expect(out).not.toContain('href=');
  });

  it('data-joko-link 可挂任意允许标签(span/div/img)', () => {
    expect(ok('<span data-joko-link="http://a.com/">x</span>')).toBe(
      '<span data-joko-link="http://a.com/">x</span>',
    );
    const img = ok(`<img src="${GOOD_IMG}" data-joko-link="https://a.com/p">`);
    expect(img).toContain('data-joko-link="https://a.com/p"');
  });

  it('显式 data-joko-link 优先于 <a> 的 href', () => {
    const out = ok('<a href="https://evil.com" data-joko-link="https://good.com">x</a>');
    expect(out).toBe('<a data-joko-link="https://good.com">x</a>');
  });

  it('非 http/https 协议整属性丢(元素与文字保留)', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://a.com/f',
      'file:///etc/passwd',
      `joko-media://blobs/${HASH}.png`,
      'https//missing-colon.com',
      '//protocol-relative.com',
    ]) {
      const o = ok(`<a href="${bad}">点我</a>`);
      expect(o, bad).toBe('<a>点我</a>');
    }
  });

  it('值内出现空白/控制字符即拒(URL 构造器会剥 TAB/CR/LF,原文校验防混淆)', () => {
    for (const bad of ['https://a.com/\npath', 'https://a.com/ path', 'https://a.\tcom/']) {
      const o = ok(`<span data-joko-link="${bad}">x</span>`);
      expect(o, JSON.stringify(bad)).toBe('<span>x</span>');
    }
  });

  it('超长(>2048)整属性丢', () => {
    const long = `https://a.com/${'x'.repeat(2048)}`;
    expect(ok(`<a href="${long}">x</a>`)).toBe('<a>x</a>');
  });

  it('与合法 data-joko-action 同挂时动作优先,链接声明被忽略', () => {
    const out = ok('<button data-joko-action="U1" data-joko-link="https://a.com/">x</button>');
    expect(out).toContain('data-joko-action="U1"');
    expect(out).not.toContain('data-joko-link');
  });

  it('音频插槽上的 data-joko-link 被忽略(插槽由宿主整体接管)', () => {
    const mp3 = `joko-media://blobs/${'c'.repeat(64)}.mp3`;
    const out = ok(`<div data-joko-audio="${mp3}" data-joko-link="https://a.com/">x</div>`);
    expect(out).toContain('data-joko-audio=');
    expect(out).not.toContain('data-joko-link');
  });

  it('<a> 的其它属性(target/rel/onclick/download)一律剥除', () => {
    const out = ok(
      '<a href="https://a.com/" target="_blank" rel="opener" onclick="x()" download>x</a>',
    );
    expect(out).toBe('<a data-joko-link="https://a.com/">x</a>');
  });
});

describe('sanitizeExtensionCardHtml · 声明式 PR 槽位、归档、复制与会话跳转(D4-4C-2B)', () => {
  it('data-joko-pr-merge-action 在无直接 action 且 merge-ready 合法时提升为 data-joko-action', () => {
    const out = ok('<button data-joko-pr-merge-ready="acme/app#42" data-joko-pr-merge-action="pr:merge:42">Merge</button>');
    expect(out).toContain('data-joko-action="pr:merge:42"');
    expect(out).toContain('data-joko-pr-merge-ready="acme/app#42"');
    expect(out).not.toContain('data-joko-pr-merge-action');
    const invalidReady = ok('<button data-joko-pr-merge-ready="bad" data-joko-pr-merge-action="pr:merge:42">Merge</button>');
    expect(invalidReady).not.toContain('data-joko-action');
    expect(invalidReady).not.toContain('data-joko-pr-merge-ready');
    const explicitAction = ok('<button data-joko-action="pr:open" data-joko-pr-merge-ready="acme/app#42" data-joko-pr-merge-action="pr:merge:42">Open</button>');
    expect(explicitAction).toContain('data-joko-action="pr:open"');
    expect(explicitAction).toContain('data-joko-pr-merge-ready="acme/app#42"');
  });

  it("keeps a bounded remote task source and drops ambiguous or privileged destinations", () => {
    expect(ok('<button data-joko-action="open" data-joko-session-link="joko://session/task?device=other">Task</button>'))
      .toContain('data-joko-session-link="joko://session/task?device=other"');
    expect(ok('<a href="joko://session/task?server=one-2">Task</a>'))
      .toBe('<a data-joko-link="joko://session/task?server=one-2">Task</a>');
    for (const suffix of ["device=local", "server=local", "server=", "device=other&server=one", "profile=mine",
      "server=https://host", "server=one#two", "server=" + "a".repeat(129), "device=%61"]) {
      expect(ok('<a href="joko://session/task?' + suffix + '">Task</a>')).not.toContain("data-joko-link");
    }
  });

  it('data-joko-session-link 与 joko://session/<id> 链接仅放行 Joko 协议且拒绝非法组合', () => {
    const out = ok(
      '<button data-joko-action="open:worker" data-joko-session-link="joko://session/worker_123">Inspect</button>' +
      '<a href="joko://session/task-abc">Open task</a>',
    );
    expect(out).toContain('data-joko-session-link="joko://session/worker_123"');
    expect(out).toContain('<a data-joko-link="joko://session/task-abc">Open task</a>');
    const rejected = ok(
      '<button data-joko-action="a" data-joko-prompt="ask" data-joko-session-link="joko://session/worker_123">Bad</button>' +
      '<button data-joko-action="b" data-joko-session-link="javascript:alert(1)">Bad2</button>' +
      '<a href="other://session/task-abc">Bad3</a>',
    );
    expect(rejected).not.toContain('data-joko-session-link');
    expect(rejected).not.toContain('data-joko-link');
  });

  it('data-joko-task-archive 保留 state 与 auto 修饰，且与 action/link 互斥', () => {
    const out = ok(
      '<button data-joko-task-archive="acme/app#7" data-joko-task-archive-state="merged" data-joko-task-archive-auto="">Archive</button>' +
      '<button data-joko-task-archive="acme/app#8" data-joko-task-archive-state="invalid">Archive2</button>' +
      '<button data-joko-action="noop" data-joko-task-archive="acme/app#9">Conflict</button>',
    );
    expect(out).toContain('data-joko-task-archive="acme/app#7"');
    expect(out).toContain('data-joko-task-archive-state="merged"');
    expect(out).toContain('data-joko-task-archive-auto=""');
    expect(out).toContain('data-joko-task-archive="acme/app#8"');
    expect(out).not.toContain('data-joko-task-archive-state="invalid"');
    expect(out).not.toContain('acme/app#9');
  });

  it('data-joko-copy-link 仅放行 http/https URL 且与 action/link/archive 互斥', () => {
    const out = ok(
      '<button data-joko-copy-link="https://github.com/acme/app/pull/42">Copy</button>' +
      '<button data-joko-copy-link="joko://session/task-1">RejectSession</button>' +
      '<button data-joko-copy-link="https://user:pass@github.com/acme/app/pull/42">RejectCred</button>' +
      '<button data-joko-task-archive="acme/app#42" data-joko-copy-link="https://github.com/acme/app/pull/42">RejectArchiveConflict</button>',
    );
    expect(out).toContain('data-joko-copy-link="https://github.com/acme/app/pull/42"');
    expect(out).not.toContain('joko://session/task-1');
    expect(out).not.toContain('user:pass');
    expect(out.match(/data-joko-copy-link=/g)?.length).toBe(1);
  });

  it('保留声明式卡片修饰属性(live-label/toggle/disclosure/primary/selected/pr-settings/width/placement)', () => {
    const out = ok(
      '<div data-joko-width="full" data-joko-placement="turn-end" data-joko-pr-settings="PR Checks">' +
      '<span data-joko-live-label="Live">Live</span>' +
      '<button data-joko-primary="" data-joko-selected="" data-joko-toggle="on" data-joko-disclosure="open">Toggle</button>' +
      '</div>',
    );
    expect(out).toContain('data-joko-width="full"');
    expect(out).toContain('data-joko-placement="turn-end"');
    expect(out).toContain('data-joko-pr-settings="PR Checks"');
    expect(out).toContain('data-joko-live-label="Live"');
    expect(out).toContain('data-joko-primary=""');
    expect(out).toContain('data-joko-selected=""');
    expect(out).toContain('data-joko-toggle="on"');
    expect(out).toContain('data-joko-disclosure="open" aria-expanded="true"');
  });
});
