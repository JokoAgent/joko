import { randomUuid } from "../web-crypto.js";

// Transfer selected, already rendered media without sharing app-local URLs,
// access tokens, click handlers or the surrounding theme.
export function selectedImage(image: HTMLImageElement, parent: HTMLElement): void {
  if (image.closest('.avatar, [aria-hidden=true], .rich-answer-video, video')) return;
  const source = image.currentSrc || image.src;
  const target = parent.ownerDocument.createElement("img");
  if (/^data:image\/(?:gif|png|jpeg|webp|avif);base64,[a-z0-9+/]+=*$/iu.test(source)) target.src = source;
  else if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0
    && image.naturalWidth * image.naturalHeight <= 16_000_000) {
    const canvas = image.ownerDocument.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    try {
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, 0, 0);
      target.src = canvas.toDataURL("image/png");
    } catch { return; }
  } else return;
  target.alt = image.alt;
  const bounds = image.getBoundingClientRect();
  if (bounds.width > 0) target.width = Math.round(bounds.width);
  if (bounds.height > 0) target.height = Math.round(bounds.height);
  const fit = image.ownerDocument.defaultView?.getComputedStyle(image).objectFit;
  if (fit) target.style.objectFit = fit;
  target.style.maxWidth = "100%";
  parent.append(target);
}

export function selectedBar(element: HTMLElement, parent: HTMLElement): void {
  const shape = element.firstElementChild as HTMLElement | null;
  if (!shape || !/^[0-9.]+%$/u.test(shape.style.width) || !/^[0-9.]+%$/u.test(shape.style.marginLeft)) return;
  const track = parent.ownerDocument.createElement("div");
  const bar = parent.ownerDocument.createElement("div");
  track.style.height = "8px";
  bar.style.height = "100%";
  bar.style.width = shape.style.width;
  bar.style.marginLeft = shape.style.marginLeft;
  const ink = shape.style.backgroundColor;
  bar.style.backgroundColor = ink && !ink.includes("var(") ? ink : "currentColor";
  track.append(bar);
  parent.append(track);
}

export function copyFormulaLayout(source: Element, target: HTMLElement, computed: CSSStyleDeclaration): void {
  for (const key of ["display", "position", "top", "left", "vertical-align", "width", "height", "font-size", "line-height",
    "padding-left", "margin-left", "margin-right", "border-bottom-width", "border-bottom-style", "text-align"]) {
    const value = (source as HTMLElement).style.getPropertyValue(key) || computed.getPropertyValue(key);
    if (/^(?:[+-]?[\d.]+(?:em|px|%)?|inline(?:-block|-table)?|table(?:-cell|-row)?|relative|absolute|block|solid|center|middle|baseline)$/u.test(value)) {
      target.style.setProperty(key, value);
    }
  }
  if (/^KaTeX_[a-z]+$/iu.test(computed.fontFamily)) target.style.fontFamily = computed.fontFamily;
}

export function covered(range: Range, element: Element): boolean {
  return range.comparePoint(element, 0) === 0 && range.comparePoint(element, element.childNodes.length) === 0;
}

const mathTags = new Set(("math mrow mi mo mn mtext mspace ms msub msup msubsup mover munder munderover mfrac "
  + "msqrt mroot mstyle mtable mtr mtd mpadded mphantom menclose semantics").split(" "));

export function selectedFormula(element: Element, range: Range, parent: HTMLElement): string | undefined {
  const visual = element.querySelector(".katex-html");
  const source = element.querySelector(".katex-mathml math");
  if (!visual || !source) return;
  if (!covered(range, visual)) {
    const walker = element.ownerDocument.createTreeWalker(visual, 5);
    let complete = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === 1 && (node as Element).localName === "svg" && !covered(range, node as Element)) return;
      if (node.nodeType !== 3 || !node.textContent?.replace(/[\s\u200B]/gu, "")) continue;
      if (range.comparePoint(node, 0) !== 0 || range.comparePoint(node, node.textContent.length) !== 0) return;
      complete = true;
    }
    if (!complete) return;
  }
  const transfer = (node: Element, container: Element): void => {
    if (!mathTags.has(node.localName)) return;
    const target = parent.ownerDocument.createElementNS("http://www.w3.org/1998/Math/MathML", node.localName);
    for (const attr of node.attributes) {
      if (/^(display|mathvariant|stretchy|fence|separator|accent|accentunder|linethickness|columnalign|rowalign|rowspacing|columnspacing|width)$/u.test(attr.name)) {
        target.setAttribute(attr.name, attr.value);
      }
    }
    for (const child of node.childNodes) {
      if (child.nodeType === 3) target.append(child.textContent ?? "");
      else if (child.nodeType === 1) transfer(child as Element, target);
    }
    container.append(target);
  };
  transfer(source, parent);
  return visual.textContent?.replace(/\u200B/gu, "") ?? "";
}

const drawingTags = new Set(("svg g rect circle line path ellipse polygon polyline text tspan defs symbol "
  + "marker clipPath mask pattern use linearGradient radialGradient stop").split(" "));
const geometry = new Set(("viewBox preserveAspectRatio x y dx dy x1 x2 y1 y2 cx cy r rx ry width height d points transform "
  + "opacity fill-opacity stroke-opacity fill-rule stroke-width stroke-linecap stroke-linejoin stroke-dasharray "
  + "text-anchor dominant-baseline font-size font-weight markerWidth markerHeight markerUnits refX refY orient offset "
  + "clipPathUnits gradientUnits gradientTransform").split(" "));

export function selectedFigure(svg: SVGSVGElement, range: Range, parent?: HTMLElement): string {
  if (svg.closest(".timeline-reference-chip, .rich-answer-icon-row") || !svg.closest(".timeline-mermaid__diagram, [data-rich-answer], .katex-html")) return "";
  const full = covered(range, svg);
  const doc = parent?.ownerDocument ?? svg.ownerDocument.implementation.createHTMLDocument("");
  const ids = new Map(Array.from(svg.querySelectorAll("[id]"), (child, i) => [child.id, "drawing-" + i]));
  const prefix = "s" + randomUuid() + "-";
  const paint = (value: string): string | undefined => {
    const url = /^url\(["']?([^"')]+)["']?\)$/u.exec(value);
    if (url) {
      const [address, fragment] = url[1]!.split("#");
      if (address && address !== svg.ownerDocument.URL.split("#")[0]) return;
      const id = fragment && ids.get(fragment);
      if (id) return "url(#" + prefix + id + ")";
      return;
    }
    if (/^(none|currentColor|transparent|#[a-f0-9]{3,8}|rgba?\([\d.,% /]+\))$/iu.test(value)) return value;
    if (value.startsWith("var(")) return "currentColor";
  };
  const labels: string[] = [];
  function transfer(node: SVGElement, container: Element): void {
    if (!drawingTags.has(node.localName) || (!full && !range.intersectsNode(node))) return;
    const computed = node.ownerDocument.defaultView?.getComputedStyle(node);
    if ((computed?.display === "none" && !node.closest("defs")) || computed?.visibility === "hidden"
      || computed?.opacity === "0" || node.getAttribute("opacity") === "0") return;
    const copy = doc.createElementNS("http://www.w3.org/2000/svg", node.localName);
    if (node.id && ids.has(node.id)) copy.id = prefix + ids.get(node.id);
    for (const attr of node.attributes) {
      if (geometry.has(attr.name) && !/url\s*\(/iu.test(attr.value)) copy.setAttribute(attr.name, attr.value);
      if (attr.localName === "href" && node.localName === "use" && attr.value.startsWith("#")) {
        const id = ids.get(attr.value.slice(1));
        if (id) copy.setAttribute("href", "#" + prefix + id);
      }
    }
    for (const key of ["fill", "stroke", "stop-color", "marker-end", "marker-start", "clip-path", "mask"]) {
      const authored = node.style.getPropertyValue(key) || node.getAttribute(key);
      const chart = !!node.closest(".rich-answer-chart");
      const useInk = !authored && ((chart && key === "stroke" && node.localName === "line")
        || (key === "fill" && (node.localName === "text" || !!node.closest(".katex-html"))));
      const value = useInk ? "currentColor" : paint(authored || computed?.getPropertyValue(key) || "");
      if (value) copy.setAttribute(key, value);
    }
    for (const child of node.childNodes) {
      if (child.nodeType === 3 && node.matches("text, tspan")) {
        if (!full && !range.intersectsNode(child)) continue;
        const label = (child.textContent ?? "").slice(child === range.startContainer ? range.startOffset : 0,
          child === range.endContainer ? range.endOffset : undefined);
        copy.append(label);
        if (!node.closest("defs")) labels.push(label);
      } else if (child.nodeType === 1) transfer(child as SVGElement, copy);
    }
    container.append(copy);
  }
  transfer(svg, full && parent ? parent : doc.createElement("div"));
  const text = labels.join(" ");
  if (!full) parent?.append(text);
  return text;
}
