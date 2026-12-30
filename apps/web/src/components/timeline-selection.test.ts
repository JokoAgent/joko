// @vitest-environment jsdom
import type { ClipboardEvent } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { renderToString } from "katex";
import { copyTimelineSelection } from "./timeline-selection.js";

afterEach(() => {
  window.getSelection()!.removeAllRanges();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mounted(html: string) {
  const root = document.body.appendChild(document.createElement("section"));
  root.innerHTML = html;
  const selection = window.getSelection()!;
  selection.selectAllChildren(root);
  const copy = (target: Node = root, handled = false) => {
    const data = new Map<string, string>();
    const preventDefault = vi.fn();
    copyTimelineSelection({ currentTarget: root, target, defaultPrevented: handled, preventDefault,
      clipboardData: { setData: (type: string, value: string) => data.set(type, value) } } as unknown as ClipboardEvent<HTMLElement>);
    const content = document.createElement("template");
    content.innerHTML = data.get("text/html") ?? "";
    expect(preventDefault).toHaveBeenCalledTimes(data.size ? 1 : 0);
    return { plain: data.get("text/plain"), html: data.get("text/html"), pasted: content.content, count: data.size };
  };
  return { root, copy, selection };
}

it("copies visible details, ordered ordinals, task states, gaps and empty table cells without controls", () => {
  const { root, copy, selection } = mounted('<ol start="4" reversed><li>outside</li><li value="8">outside</li><li>inside</li><li></li><li>last</li></ol>'
    + '<details><summary>read</summary>private</details><details open><summary>shown</summary><p>body</p></details>'
    + '<div style="display:grid"><span>Label</span><strong>Result</strong></div>'
    + '<table><tbody><tr><td>First</td><td></td><td>Last</td></tr></tbody></table>'
    + '<ul><li class="task-list-item"><input type="checkbox" checked disabled> done</li>'
    + '<li class="task-list-item"><input type="checkbox" disabled> later</li></ul>'
    + '<span data-rendered-share-exclude>toolbar</span><span class="sr-only">private</span>'
    + '<span style="user-select:none">hidden</span><span style="opacity:0">mirrored</span>'
    + '<div data-timeline-search-only>duplicate</div><input value="password"><button>Action</button>');
  selection.setBaseAndExtent(root.querySelector("li:nth-child(3)")!.firstChild!, 0, root, root.childNodes.length);
  const { plain, html, pasted } = copy();
  expect(pasted.querySelector("ol")?.start).toBe(7);
  expect(pasted.querySelector("ol")?.reversed).toBe(true);
  expect(pasted.querySelectorAll("ol>li")).toHaveLength(3);
  expect(pasted.querySelectorAll("td")).toHaveLength(3);
  for (const phrase of ["read", "shown", "body", "Label Result", "☑ done", "☐ later"]) {
    expect(plain).toContain(phrase);
    expect(pasted.textContent).toContain(phrase);
  }
  expect(plain).toContain("First\t\tLast");
  for (const value of [plain, html]) expect(value).not.toMatch(/outside|private|password|hidden|toolbar|Action|mirrored|duplicate|input|button/u);
});

it("keeps literal reference labels and preformatted fragments while excluding internal routes and active attributes", () => {
  const { root, selection, copy } = mounted('<p style="white-space:pre-wrap;color:red" data-token="private">'
    + '<a href="https://example.invalid/docs" target="_blank"><b>unselected  One\n  Two</b></a>'
    + '<a class="timeline-reference-chip" href="https://example.invalid/private" style="user-select:none">Path</a>'
    + '<a href="https://person:secret@example.invalid">Label</a><a href="javascript:void(0)">Inert</a>'
    + '<del>End omitted</del></p>');
  selection.setBaseAndExtent(root.querySelector("b")!.firstChild!, 10, root.querySelector("del")!.firstChild!, 3);
  const { plain, html, pasted } = copy();
  expect(plain).toBe("  One\n  TwoPathLabelInertEnd");
  expect(pasted.querySelectorAll("a")).toHaveLength(1);
  expect(pasted.querySelector("a b")?.textContent).toBe("  One\n  Two");
  expect(pasted.querySelector("p")?.style.whiteSpace).toBe("pre-wrap");
  expect(pasted.querySelector("del")?.textContent).toBe("End");
  expect(html).not.toMatch(/unselected|omitted|private|secret|javascript|red|target=|data-token/u);
});

it.each(["textarea", "input", "select", "div contenteditable=true"])("leaves %s and a prior handler alone", control => {
  const { root, copy, selection } = mounted("<strong>visible</strong><" + control + "></" + control.split(" ")[0] + ">");
  const text = root.querySelector("strong")!;
  selection.selectAllChildren(text);
  expect(copy(root.lastChild!).count).toBe(0);
  expect(copy(text, true).count).toBe(0);
  const other = document.body.appendChild(document.createTextNode("other"));
  selection.setBaseAndExtent(text.firstChild!, 0, other, 5);
  expect(copy(text).count).toBe(0);
  selection.collapse(text.firstChild!, 0);
  expect(copy(text).count).toBe(0);
});

it("transfers one full equation and never expands a partial selection to its unselected source", () => {
  const { root, copy, selection } = mounted(renderToString("ab + cd", { output: "htmlAndMathml" }));
  const full = copy();
  expect(full.pasted.querySelectorAll("math")).toHaveLength(1);
  expect(full.pasted.querySelector("annotation")).toBeNull();
  expect(full.pasted.textContent).toBe("ab+cd");
  const part = root.querySelector(".katex-html .mathnormal")!.firstChild!;
  selection.setBaseAndExtent(part, 0, part, 1);
  const one = copy();
  expect(one.plain).toBe("a");
  expect(one.pasted.textContent).toBe("a");
  expect(one.pasted.querySelector("math")).toBeNull();
});

it("keeps only self-contained local drawing references and user-visible chart labels", () => {
  const { copy } = mounted('<div data-rich-answer>Chart<svg viewBox="0 0 160 60">'
    + '<defs><marker id="arrow"><path d="M0 0L5 5"/></marker></defs>'
    + '<style>.private{fill:red}</style><text x="20" y="12">North</text>'
    + '<path d="M1 1L12 12" marker-end="url(#arrow)" stroke="#ff9800"/>'
    + '<rect width="40" height="10" fill="url(https://example.invalid/private)"/>'
    + '<use href="https://example.invalid/private"/><text style="display:none">hidden</text></svg></div>');
  const { html, plain, pasted } = copy();
  expect(pasted.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 160 60");
  const line = pasted.querySelector("svg > path")!;
  expect(line.getAttribute("marker-end")).toBe("url(#" + pasted.querySelector("marker")!.id + ")");
  expect(line.getAttribute("stroke")).toBe("#ff9800");
  expect(plain).toContain("North");
  for (const value of [html, plain]) expect(value).not.toMatch(/private|hidden|example\.invalid/u);
});

it("keeps bounded image artwork in mixed selections, leaving a standalone image to native copy", () => {
  const source = "data:image/png;base64,AAAA";
  const { root, selection, copy } = mounted('Start<button class="timeline-workspace-image"><img alt="Map" src="' + source
    + '"></button><img src="blob:private" alt="Unavailable">End');
  const img = root.querySelector("img")!;
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 64, 32));
  const { html, pasted } = copy();
  expect(pasted.querySelector("img")?.getAttribute("src")).toBe(source);
  expect(pasted.querySelector("img")?.width).toBe(64);
  expect(html).not.toMatch(/button|blob:|private/u);
  selection.selectAllChildren(root.querySelector("button")!);
  expect(copy(img).count).toBe(0);
});

it("copies a partial chart label without expanding it to hidden siblings or the chart geometry", () => {
  const { root, copy, selection } = mounted('<div data-rich-answer><svg viewBox="0 0 100 50"><text>one<tspan style="display:none">hidden</tspan>'
    + 'two</text><text>outside</text><path d="M1 1L4 4"/></svg></div>');
  const text = root.querySelector("text")!;
  selection.setBaseAndExtent(text.firstChild!, 1, text.lastChild!, 2);
  const { html, plain, pasted } = copy(text);
  expect(plain?.replaceAll(" ", "")).toBe("netw");
  expect(pasted.textContent).toBe(plain);
  expect(html).not.toMatch(/hidden|outside|svg|path/u);
});

it("retains complete bar proportions and omits the video player, internal URLs and host colors", () => {
  const { copy } = mounted('<figure class="rich-answer-chart" style="color:red"><figcaption>Status</figcaption>'
    + '<div class="rich-answer-track"><div style="width:60%;margin-left:20%"></div></div></figure>'
    + '<div class="rich-answer__video-site"><button><img src="blob:preview"><span>Play</span></button>'
    + '<a href="https://example.invalid/watch">Watch</a></div>');
  const { pasted, html, plain } = copy();
  const bar = Array.from(pasted.querySelectorAll("div")).find(item => item.style.width === "60%");
  expect(bar?.style.marginLeft).toBe("20%");
  expect(bar?.style.backgroundColor.toLowerCase()).toBe("currentcolor");
  expect(html).not.toMatch(/Play|preview|red|button/u);
  expect(plain).toContain("Status");
  expect(pasted.querySelector("a")?.textContent).toBe("Watch");
});

it("preserves partial mathematical layout and stays on the selected side of a fraction", () => {
  const { root, copy, selection } = mounted(renderToString("\\frac{12}{34}", { output: "htmlAndMathml" }));
  const numerator = Array.from(root.querySelectorAll(".katex-html span")).find(span => span.textContent === "12" && !span.firstElementChild)!;
  selection.setBaseAndExtent(numerator.firstChild!, 1, numerator.firstChild!, 2);
  const { pasted, html, plain } = copy(numerator);
  expect(plain).toBe("2");
  expect(pasted.textContent).toBe("2");
  expect(pasted.querySelector("[style*='top:']")).not.toBeNull();
  expect(html).not.toMatch(/mathml|annotation|frac/u);
});
