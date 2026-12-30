// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { ReadableStream } from "node:stream/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMobilePdfViewerCommand,
  buildMobilePdfViewerHtml,
  type MobilePdfReadingPosition,
  type MobilePdfJsRuntimeBundle
} from "./mobile-pdf-viewer";

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.innerHTML = "<head></head><body></body>";
});

describe("offline mobile PDF viewer runtime", () => {
  it.each([false, true])("opens verified bytes and reaches the selected reading position by a PDF link or resume, resume=%s", async (resume) => {
    const posted: Record<string, unknown>[] = [];
    let captured: Uint8Array | undefined;
    const targetRef = { num: 5, gen: 0 };
    const getPageIndex = vi.fn(async () => 1);
    const getPermissions = vi.fn(async () => [512]); // The PDF allows accessibility extraction and denies ordinary copying.
    const streamTextContent = vi.fn();
    const scrollToDestination = vi.fn();
    const testWindow = window as unknown as Window & {
      ReactNativeWebView: { postMessage(value: string): void };
      pdfjsWorker: object;
      pdfjsLib: { AnnotationType: { LINK: number }; PermissionFlag: { COPY: number }; getDocument(input: { data: Uint8Array }): {
        promise: Promise<{ numPages: number; getPage(pageNumber: number): Promise<unknown>;
          getPermissions(): Promise<number[]>;
          getPageIndex(ref: typeof targetRef): Promise<number>; destroy(): Promise<void> }>;
        destroy(): Promise<void>;
      } };
    };
    testWindow.ReactNativeWebView = { postMessage(value) { posted.push(JSON.parse(value) as Record<string, unknown>); } };
    testWindow.pdfjsWorker = {};
    testWindow.pdfjsLib = {
      AnnotationType: { LINK: 2 },
      PermissionFlag: { COPY: 16 },
      getDocument(input) {
        captured = Uint8Array.from(input.data);
        return {
          promise: Promise.resolve({
            numPages: 2,
            getPageIndex,
            getPermissions,
            async getPage(pageNumber) {
              return {
                view: [0, 0, 100, 120],
                streamTextContent,
                getViewport({ scale }: { scale: number }) {
                  const point = (x: number, y: number) => [x * scale, (120 - y) * scale];
                  return { width: 100 * scale, height: 120 * scale, convertToViewportPoint: point,
                    convertToViewportRectangle: ([left, bottom, right, top]: [number, number, number, number]) => [
                      ...point(left, bottom), ...point(right, top)
                    ] };
                },
                async getAnnotations() { return pageNumber === 1 ? [
                  { annotationType: 2, rect: [10, 90, 40, 110], dest: [targetRef, { name: "XYZ" }, 20, 80, null] },
                  { annotationType: 2, rect: [10, 60, 40, 80], url: "https://example.invalid/" },
                  { annotationType: 2, rect: [10, 30, 40, 50], dest: "named-destination" }
                ] : []; },
                render() { return { promise: Promise.resolve(), cancel() {} }; }
              };
            },
            async destroy() {}
          }),
          async destroy() {}
        };
      }
    };
    Object.defineProperty(window, "crypto", { configurable: true, value: {} });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
    const scrollToPage = vi.fn();
    const findElement = document.getElementById.bind(document);
    vi.spyOn(document, "getElementById").mockImplementation(id => {
      const element = findElement(id);
      if (id === "page-2" && element !== null) element.scrollIntoView = scrollToPage;
      if (id === "pages" && element !== null) element.scrollTo = scrollToDestination;
      return element;
    });
    if (!resume) vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.id === "page-2" || this instanceof HTMLCanvasElement && this.closest("#page-2")
        ? new DOMRect(0, 960, 240, 288) : new DOMRect(0, 0, 250, 300);
    });

    const bytes = await openViewer(posted, resume ? { page: 2, zoomPercent: 125, fitToWidth: false } : undefined);
    if (!resume) {
      await vi.waitFor(() => expect(document.querySelector('[role="link"]')).not.toBeNull());
      const links = document.querySelectorAll<HTMLButtonElement>('[role="link"]');
      expect(links).toHaveLength(1);
      expect(links[0]!.style.left).toBe("10%");
      expect(links[0]!.style.width).toBe("30%");
      expect(document.querySelector("#page-2 canvas")).toBeNull();
      expect(getPageIndex).not.toHaveBeenCalled();
      links[0]!.click();
      await vi.waitFor(() => expect(scrollToDestination).toHaveBeenCalledWith({ top: 1056, left: 48 }));
      expect(getPageIndex).toHaveBeenCalledWith(targetRef);
    }
    await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({
      type: "joko-pdf-viewer/status", state: "complete", pageCount: 2, renderedPages: 2
    })));
    expect(posted).toContainEqual({ type: "joko-pdf-viewer/position", instanceId: "runtime-1", page: 2,
      zoomPercent: resume ? 125 : 100, fitToWidth: !resume });
    expect(scrollToPage).toHaveBeenCalledTimes(resume ? 1 : 0);
    expect(captured).toEqual(bytes);
    expect(posted.some((message) => message["state"] === "error")).toBe(false);
    expect(document.querySelectorAll(".page")).toHaveLength(2);
    expect(document.querySelectorAll("canvas")).toHaveLength(2);
    expect(getPermissions).toHaveBeenCalledOnce();
    expect(streamTextContent).not.toHaveBeenCalled();
    expect(document.querySelector(".page-text")).toBeNull();
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 1, open: true }));
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 2, open: false }));
    expect(document.querySelector<HTMLFormElement>("#find-form")?.hidden).toBe(true);
    expect(posted.at(-1)).toMatchObject({ canFind: false });

    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "dispose" }));
    await vi.waitFor(() => expect(document.querySelectorAll(".page")).toHaveLength(0));
  });

  it("bounds concurrent draws and releases pages after scrolling, searching, zooming and disposal", async () => {
    const posted: Record<string, unknown>[] = [];
    let finishDraws!: () => void;
    const drawGate = new Promise<void>(resolve => { finishDraws = resolve; });
    let finishFirstPageLinks!: (links: never[]) => void;
    const pendingLinks = new Promise<never[]>(resolve => { finishFirstPageLinks = resolve; });
    let active = 0;
    let peak = 0;
    const proxies = Array.from({ length: 8 }, (_, index) => ({
      view: [0, 0, 100, 120],
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 120 * scale, scale, userUnit: 1 }),
      render: vi.fn(() => {
        peak = Math.max(peak, ++active);
        return { promise: drawGate.finally(() => { active--; }), cancel: vi.fn() };
      }),
      getAnnotations: () => index === 0 ? pendingLinks : Promise.resolve([]),
      streamTextContent: () => new ReadableStream({
        start(controller) { controller.enqueue({ items: [{ str: "Page text" }] }); controller.close(); }
      }),
      cleanup: vi.fn()
    }));
    const getPage = vi.fn(async (number: number) => proxies[number - 1]!);
    const destroy = vi.fn(async () => undefined);
    Object.assign(window, {
      ReactNativeWebView: { postMessage: (value: string) => posted.push(JSON.parse(value) as Record<string, unknown>) },
      pdfjsWorker: {},
      pdfjsLib: {
        AnnotationType: { LINK: 2 }, PermissionFlag: { COPY: 16 },
        TextLayer: class { textDivs = []; async render() {} cancel() {} },
        getDocument: () => ({ promise: Promise.resolve({ numPages: proxies.length, getPage, getPermissions: async () => [16] }), destroy })
      }
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
    let atEnd = false;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const section = this.closest<HTMLElement>(".page");
      const visible = !section || (Number(section.dataset.page) > 6) === atEnd;
      return new DOMRect(0, visible ? 0 : 1_000, 250, 300);
    });

    await openViewer(posted);
    await vi.waitFor(() => expect(active).toBe(2));
    expect(getPage.mock.calls).toEqual([[1], [2]]);
    finishDraws();
    const canvases = () => Array.from(document.querySelectorAll("canvas"), canvas => canvas.closest(".page")!.id);
    await vi.waitFor(() => expect(canvases()).toEqual(["page-1", "page-2", "page-3", "page-4", "page-5", "page-6"]));
    expect(peak).toBe(2);
    atEnd = true;
    document.getElementById("pages")!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(canvases()).toEqual(["page-3", "page-4", "page-5", "page-6", "page-7", "page-8"]));
    expect(proxies[0]!.cleanup).not.toHaveBeenCalled();
    expect(proxies[1]!.cleanup).toHaveBeenCalledOnce();

    getPage.mockClear();
    const find = buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 1, open: true });
    dispatch(find);
    expect(posted.at(-1)).toMatchObject({ type: "joko-pdf-viewer/status", findSequence: 1, findOpen: true });
    document.querySelector<HTMLInputElement>("#find-text")!.value = "absent";
    dispatch(find);
    expect(document.querySelector<HTMLFormElement>("#find-form")!.hidden).toBe(false);
    expect(document.querySelector<HTMLInputElement>("#find-text")!.value).toBe("absent");
    document.getElementById("find-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(document.getElementById("find-result")!.textContent).toContain("0"));
    expect(getPage.mock.calls).toEqual([[1], [2], [3], [4], [5], [6], [7], [8]]);
    expect(proxies[1]!.cleanup).toHaveBeenCalledTimes(2);
    document.getElementById("find-close")!.click();
    expect(posted.at(-1)).toMatchObject({ type: "joko-pdf-viewer/status", findSequence: 1 });
    expect(posted.at(-1)).not.toHaveProperty("findOpen");
    dispatch(find);
    expect(posted.at(-1)).not.toHaveProperty("findOpen");
    expect(document.querySelector<HTMLFormElement>("#find-form")!.hidden).toBe(true);
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 2, open: true }));
    expect(document.querySelector<HTMLFormElement>("#find-form")!.hidden).toBe(false);
    const query = document.querySelector<HTMLInputElement>("#find-text")!;
    expect(query.value).toBe("absent");
    expect(document.getElementById("find-result")!.textContent).toContain("0");
    expect(getPage).toHaveBeenCalledTimes(8);
    query.value = "Quartz";
    query.dispatchEvent(new Event("input"));
    expect(document.getElementById("find-result")!.textContent).toBe("");
    // A second open can arrive under a new ID before native sees the first acknowledgement.
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 3, open: true }));
    expect(document.querySelector<HTMLFormElement>("#find-form")!.hidden).toBe(false);
    expect(document.querySelector<HTMLInputElement>("#find-text")!.value).toBe("Quartz");
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 4, open: false }));
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 3, open: true }));
    expect(document.querySelector<HTMLFormElement>("#find-form")!.hidden).toBe(true);
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 5, open: true }));
    expect(query.value).toBe("Quartz");
    expect(getPage).toHaveBeenCalledTimes(8);
    for (const proxy of [proxies[0]!, ...proxies.slice(2)]) expect(proxy.cleanup).not.toHaveBeenCalled();
    finishFirstPageLinks([]);
    await vi.waitFor(() => expect(proxies[0]!.cleanup).toHaveBeenCalledOnce());

    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "zoom-in" }));
    await vi.waitFor(() => expect(proxies[7]!.render).toHaveBeenCalledTimes(2));
    expect(canvases()).toEqual(["page-7", "page-8"]);
    for (const proxy of proxies.slice(2)) expect(proxy.cleanup).toHaveBeenCalledOnce();
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "dispose" }));
    await vi.waitFor(() => expect(canvases()).toEqual([]));
    expect(destroy).toHaveBeenCalledOnce();
    expect(query.value).toBe("");
    expect(document.getElementById("find-result")!.textContent).toBe("");
    expect(posted.some(message => /absent|Quartz/u.test(JSON.stringify(message)))).toBe(false);
    for (const proxy of proxies.slice(6)) expect(proxy.cleanup).toHaveBeenCalledTimes(2);
    expect(posted.some(message => message["state"] === "error")).toBe(false);
    const readCommand = vi.fn(() => buildMobilePdfViewerCommand("runtime-1", { command: "find", sequence: 6, open: true }));
    for (const target of [window, document]) {
      const event = new MessageEvent("message");
      Object.defineProperty(event, "data", { get: readCommand });
      target.dispatchEvent(event);
    }
    expect(readCommand).not.toHaveBeenCalled();
  });

  it("scales monotonically relative to fittedScale on a 390pt screen across zoom-out, zoom-in, double-tap, and wide/landscape pinch", async () => {
    const posted: Record<string, unknown>[] = [];
    const requestedScales: number[] = [];
    // Wide 1600pt landscape PDF on a 390pt iPhone screen (available = 390 - 34 = 356px -> fittedScale = 356 / 1600 = 0.2225)
    const naturalWidth = 1600;
    const naturalHeight = 900;
    const pageProxy = {
      view: [0, 0, naturalWidth, naturalHeight],
      getViewport: ({ scale }: { scale: number }) => ({
        width: naturalWidth * scale,
        height: naturalHeight * scale,
        scale,
        userUnit: 1,
      }),
      render: vi.fn(({ viewport }: { viewport: { scale: number } }) => {
        requestedScales.push(viewport.scale);
        return { promise: Promise.resolve(), cancel: vi.fn() };
      }),
      getAnnotations: async () => [],
      streamTextContent: () => new ReadableStream({ start(c) { c.close(); } }),
      cleanup: vi.fn(),
    };
    Object.assign(window, {
      ReactNativeWebView: { postMessage: (value: string) => posted.push(JSON.parse(value) as Record<string, unknown>) },
      pdfjsWorker: {},
      pdfjsLib: {
        AnnotationType: { LINK: 2 },
        PermissionFlag: { COPY: 16 },
        TextLayer: class { textDivs = []; async render() {} cancel() {} },
        getDocument: () => ({
          promise: Promise.resolve({
            numPages: 1,
            getPage: async () => pageProxy,
            getPermissions: async () => [16],
          }),
          destroy: async () => undefined,
        }),
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, 356, 200);
    });
    const findElement = document.getElementById.bind(document);
    vi.spyOn(document, "getElementById").mockImplementation(id => {
      const el = findElement(id);
      if (id === "pages" && el) {
        Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 390 });
        el.scrollTo = vi.fn();
      }
      return el;
    });

    await openViewer(posted);
    const fittedScale = 356 / naturalWidth; // 0.2225
    await vi.waitFor(() => expect(requestedScales).toHaveLength(1));
    expect(requestedScales[0]).toBeCloseTo(fittedScale, 5);

    const swipes = () => posted.filter(value => value["type"] === "joko-pdf-viewer/file-swipe");
    const swipe = (firstMove = 1, elapsed = 80) => {
      const target = document.getElementById("page-1")!;
      for (const [type, timeStamp, x, y] of [["touchstart", 0, 245, 100], ["touchmove", elapsed, 212, 100 + firstMove],
        ["touchend", elapsed + 30, 114, 100]] as const) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        const point = { identifier: 1, clientX: x, clientY: y };
        Object.defineProperties(event, { timeStamp: { value: timeStamp }, changedTouches: { value: [point] },
          touches: { value: type === "touchend" ? [] : [point] } });
        target.dispatchEvent(event);
      }
    };
    swipe(15); swipe(1, 650);
    const selection = window.getSelection()!;
    selection.selectAllChildren(document.getElementById("page-1")!);
    swipe();
    selection.removeAllRanges();
    const pages = document.getElementById("pages")!;
    Object.defineProperty(pages, "scrollWidth", { configurable: true, value: 430 });
    swipe();
    Object.defineProperty(pages, "scrollWidth", { configurable: true, value: 390 });
    expect(swipes()).toEqual([]);
    swipe();
    expect(swipes()).toEqual([{ type: "joko-pdf-viewer/file-swipe", instanceId: "runtime-1", direction: "next" }]);

    // Tapping Zoom Out (-) scales DOWN to 0.75 * fittedScale instead of jumping UP to 0.75 raw PDF points!
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "zoom-out" }));
    await vi.waitFor(() => expect(requestedScales).toHaveLength(2));
    expect(requestedScales[1]).toBeCloseTo(fittedScale * 0.75, 5);
    expect(requestedScales[1]!).toBeLessThan(requestedScales[0]!);
    expect(posted.at(-1)).toMatchObject({ zoomPercent: 75 });

    // Tapping Fit returns to 1.0 * fittedScale (100%), then Zoom In (+) scales UP to 1.25 * fittedScale
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "fit" }));
    await vi.waitFor(() => expect(requestedScales).toHaveLength(3));
    expect(requestedScales[2]).toBeCloseTo(fittedScale, 5);

    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "zoom-in" }));
    await vi.waitFor(() => expect(requestedScales).toHaveLength(4));
    expect(requestedScales[3]).toBeCloseTo(fittedScale * 1.25, 5);
    expect(requestedScales[3]!).toBeGreaterThan(requestedScales[2]!);
    swipe();
    expect(swipes()).toHaveLength(1);

    // Return to fit (zoom = 1.0) and test two-finger pinch on wide/landscape PDF:
    // Moving fingers slightly (spread 100 -> 90, ratio = 0.9) must NOT clamp ratio > 1!
    dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "fit" }));
    await vi.waitFor(() => expect(requestedScales).toHaveLength(5));
    const section = document.getElementById("page-1")!;
    const touchEvent = (type: string, touches: Array<{ clientX: number; clientY: number }>) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "touches", { value: touches });
      section.dispatchEvent(ev);
    };

    touchEvent("touchstart", [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }]);
    touchEvent("touchmove", [{ clientX: 105, clientY: 100 }, { clientX: 195, clientY: 100 }]); // distance 90 / spread 100 = 0.9
    expect(section.style.transform).toContain("scale(0.9)");
    touchEvent("touchend", []);
    await vi.waitFor(() => expect(requestedScales).toHaveLength(6));
    expect(requestedScales[5]).toBeCloseTo(fittedScale * 0.9, 5);
    expect(posted.at(-1)).toMatchObject({ zoomPercent: 90 });

    // Double-tap resets back to fit (1.0 * fittedScale), and a second double-tap zooms to 2.0 * fittedScale (200%)
    touchEvent("touchstart", [{ clientX: 150, clientY: 100 }]);
    touchEvent("touchend", []);
    touchEvent("touchstart", [{ clientX: 152, clientY: 100 }]);
    touchEvent("touchend", []);
    await vi.waitFor(() => expect(requestedScales).toHaveLength(7));
    expect(requestedScales[6]).toBeCloseTo(fittedScale, 5);

    touchEvent("touchstart", [{ clientX: 150, clientY: 100 }]);
    touchEvent("touchend", []);
    touchEvent("touchstart", [{ clientX: 151, clientY: 100 }]);
    touchEvent("touchend", []);
    await vi.waitFor(() => expect(requestedScales).toHaveLength(8));
    expect(requestedScales[7]).toBeCloseTo(fittedScale * 2, 5);
    expect(posted.at(-1)).toMatchObject({ zoomPercent: 200 });
    expect(swipes()).toHaveLength(1);
  });
});

async function openViewer(posted: readonly Record<string, unknown>[], resumeAt?: MobilePdfReadingPosition): Promise<Uint8Array> {
  const html = buildMobilePdfViewerHtml({ instanceId: "runtime-1", locale: "en", title: "Runtime proof",
    background: "#ffffff", surface: "#f5f5f5", ink: "#111111", muted: "#666666",
    accent: "#3366ff", border: "#dddddd",
    resumeAt }, runtimeBundle());
  document.documentElement.innerHTML = html;
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map((match) => match[1]!);
  new Function(scripts[1]!)();
  expect(posted.at(-1)).toMatchObject({ type: "joko-pdf-viewer/status", state: "ready" });

  const bytes = Uint8Array.from({ length: 80 }, (_, index) => index);
  const sha256Hex = createHash("sha256").update(bytes).digest("hex");
  dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "begin", byteSize: bytes.byteLength, sha256Hex }));
  expect(posted.at(-1)).toMatchObject({ type: "joko-pdf-viewer/ack", command: "begin", index: -1 });
  dispatch(buildMobilePdfViewerCommand("runtime-1", {
    command: "chunk", index: 0, offset: 0, base64: Buffer.from(bytes).toString("base64")
  }));
  expect(posted.at(-1)).toMatchObject({ type: "joko-pdf-viewer/ack", command: "chunk", index: 0 });
  dispatch(buildMobilePdfViewerCommand("runtime-1", { command: "commit" }));

  await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({
    type: "joko-pdf-viewer/ack", command: "commit", index: 0
  })));
  return bytes;
}

function dispatch(data: string): void {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

function runtimeBundle(): MobilePdfJsRuntimeBundle {
  const cMaps: Record<string, string> = { LICENSE: "AA==", "UniGB-UTF16-H.bcmap": "AA==" };
  for (let index = 0; index < 167; index += 1) cMaps[`Map-${index}.bcmap`] = "AA==";
  const standardFonts: Record<string, string> = {
    "FoxitSymbol.pfb": "AA==", "FoxitDingbats.pfb": "AA==", LICENSE_FOXIT: "AA==", LICENSE_LIBERATION: "AA=="
  };
  for (let index = 0; index < 12; index += 1) standardFonts[`Font-${index}.pfb`] = "AA==";
  return { version: "5.7.284", script: "var pdfjsLib={},pdfjsWorker={};" + " ".repeat(500_000),
    scriptSha256Hex: "a".repeat(64), cMaps, cMapByteSize: 1_167_747, cMapSha256Hex: "b".repeat(64),
    standardFonts, standardFontByteSize: 780_306, standardFontSha256Hex: "c".repeat(64) };
}
