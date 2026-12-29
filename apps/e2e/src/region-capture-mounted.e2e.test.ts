import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { screenshotTranslationMenu } from "@joko/contracts";
import { chromium, type Browser } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { conditionTimeoutMs } from "./test-deadlines.js";

const executable = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
const directory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mounted = executable && directory ? it : it.skip;
let browser: Browser | undefined, fixture: RealPiSystemFixture | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
  await fixture?.close({ removeRoot: true });
  fixture = undefined;
});

async function openAnnotationPage() {
  fixture = await RealPiSystemFixture.start({ webDirectory: directory! });
  browser = await chromium.launch({ executablePath: executable!, headless: true });
  const page = await browser.newPage();
  await page.addInitScript(menus => {
    const source = document.createElement("canvas");
    const width = source.width = 160, height = source.height = 90;
    const context = source.getContext("2d")!;
    const pixels = context.createImageData(width, height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        pixels.data.set([(x * 83 + y * 73) % 256, (x * 73 + y * 37) % 256, (x * 29 + y * 49) % 256, 255], i);
      }
    }
    context.putImageData(pixels, 0, 0);
    const png = () => new Promise<Blob | null>(resolve => source.toBlob(resolve, "image/png"));
    const results: { action: string; language?: string; signature: string; pixels: number[][] }[] = [];
    let revision = 1;
    const saved = (value: string) => {
      const current = menus.find(menu => menu.preference === value);
      if (!current) throw new Error("Write failed");
      return { ...current, revision: ++revision };
    };
    Object.assign(window, { redactionTestResults: results, jokoRegionCapture: {
      cancel: async () => { results.push({ action: "cancel", pixels: [], signature: "" }); },
      read: async () => ({ png: new Uint8Array(await (await png())!.arrayBuffer()), width, height,
        mode: "edit", locale: "en", dark: false, attachAvailable: true, translation: saved("pt-BR") }),
      setTranslation: async (value: string) => saved(value),
      onTranslationChanged: (listener: (menu: ReturnType<typeof saved>) => void) => {
        Object.assign(window, { importedScreenshotTarget: () => { listener(saved("zh-TW")); listener({ ...saved("de"), revision: 1 }); } });
        return () => {};
      },
      action: async (action: string, bytes: Uint8Array, language?: string) => {
        const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        context.drawImage(image, 0, 0);
        image.close();
        const samples = [[8, 8], [28, 40], [29, 40], [116, 46], [117, 46]];
        const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
        results.push({ action, language, signature: Array.from(new Uint8Array(digest)).join("-"),
          pixels: samples.map(([x, y]) => Array.from(context.getImageData(x!, y!, 1, 1).data)) });
        return true;
      },
      onShortcutStop: () => () => {}
    } });
  }, (["ui", "pt-BR", "de", "zh-TW"] as const).map(value => screenshotTranslationMenu(value, "en")));
  await page.goto(`${fixture.baseUrl}/region-capture.html`);
  const evidence = () => page.evaluate(() => Reflect.get(window, "redactionTestResults") as { action: string; language?: string; signature: string; pixels: number[][] }[]);
  const exportPng = async (name: string, count: number) => {
    await page.getByRole("button", { name, exact: true }).click();
    await expect.poll(async () => ({ count: (await evidence()).length, notice: await page.locator("#status").textContent() }),
      { timeout: conditionTimeoutMs, message: `${name} must finish exporting its PNG` }).toEqual({ count, notice: "" });
    return (await evidence()).at(-1)!;
  };
  return { page, exportPng, evidence };
}

mounted("edits and moves existing annotations without exporting selection handles or abandoned text", { timeout: 90_000 }, async () => {
  const { page, exportPng, evidence } = await openAnnotationPage();
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const area = async () => (await page.locator("#capture").boundingBox())!;
  const point = async (x: number, y: number) => {
    const box = await area();
    return [box.x + x, box.y + y] as const;
  };
  const line = async (x: number, y: number, x2: number, y2: number) => {
    await page.mouse.move(...await point(x, y));
    await page.mouse.down();
    await page.mouse.move(...await point(x2, y2), { steps: 4 });
    await page.mouse.up();
  };
  const source = await exportPng("Copy", 1);
  await click("Line");
  const ink = page.getByRole("combobox", { name: "Ink", exact: true });
  await ink.selectOption("#2f668f");
  await page.getByRole("combobox", { name: "Size", exact: true }).selectOption("2");
  await page.keyboard.down("Shift");
  await line(12, 40, 90, 50);
  await page.keyboard.up("Shift");
  const blue = await exportPng("Copy", 2);
  expect(blue.pixels[1]).toEqual([47, 102, 143, 255]);
  await click("Line");
  await page.mouse.click(...await point(28, 40));
  await page.locator("#mark-bounds").waitFor();
  expect((await exportPng("Save", 3)).signature).toBe(blue.signature);
  await ink.selectOption("#197451");
  const green = await exportPng("Copy", 4);
  expect(green.pixels[1]).toEqual([25, 116, 81, 255]);
  await line(32, 40, 32, 58);
  const moved = await exportPng("Copy", 5);
  expect(moved.pixels[1]).toEqual(source.pixels[1]);
  expect(moved.signature).not.toBe(source.signature);
  await page.keyboard.press("Shift+ArrowUp");
  expect((await exportPng("Copy", 6)).signature).not.toBe(moved.signature);
  await page.keyboard.press("Backspace");
  expect((await exportPng("Copy", 7)).signature).toBe(source.signature);
  for (const previous of [moved, green, blue]) {
    if (previous === moved) await page.keyboard.press("Control+z");
    await click("Undo");
    expect((await exportPng("Copy", (await evidence()).length + 1)).signature).toBe(previous.signature);
  }
  await click("Undo");
  await click("Text");
  await page.mouse.click(...await point(20, 12));
  const editor = page.getByRole("textbox", { name: "Edit annotation" });
  await editor.fill("one\ntwo");
  await editor.press("Escape");
  const text = await exportPng("Copy", 11);
  expect(text.signature).not.toBe(source.signature);
  await click("Text");
  await page.mouse.dblclick(...await point(24, 45));
  expect(await editor.inputValue()).toBe("one\ntwo");
  await editor.fill("discard me");
  await page.mouse.click(...await point(125, 75), { button: "right" });
  expect((await exportPng("Copy", 12)).signature).toBe(text.signature);
  await click("Text");
  await page.mouse.click(...await point(24, 20));
  await editor.fill("replacement");
  await editor.press("Control+Enter");
  expect((await exportPng("Copy", 13)).signature).not.toBe(text.signature);
  await click("Undo");
  expect((await exportPng("Attach to draft", 14)).signature).toBe(text.signature);
});

mounted("applies mosaic and blur to the PNG sent for copy or attach and restores pixels on undo", { timeout: 90_000 }, async () => {
  const { page, evidence, exportPng } = await openAnnotationPage();
  const original = await exportPng("Copy", 1);
  const drag = async (left: number, right: number) => {
    const bounds = (await page.locator("#capture").boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * left, bounds.y + bounds.height * 0.18);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * right, bounds.y + bounds.height * 0.82, { steps: 5 });
    await page.mouse.up();
  };
  await page.getByRole("button", { name: "Mosaic", exact: true }).click();
  await drag(0.125, 0.45);
  const mosaic = await exportPng("Copy", 2);
  expect(mosaic.pixels[0]).toEqual(original.pixels[0]);
  expect(mosaic.pixels[1]).toEqual(mosaic.pixels[2]);
  expect(mosaic.pixels[1]).not.toEqual(original.pixels[1]);
  expect(mosaic.pixels.slice(3)).toEqual(original.pixels.slice(3));
  await page.getByRole("button", { name: "Blur", exact: true }).click();
  await drag(0.55, 0.86);
  const blurred = await exportPng("Attach to draft", 3);
  expect(blurred.action).toBe("attach");
  expect(blurred.pixels.slice(0, 3)).toEqual(mosaic.pixels.slice(0, 3));
  expect(blurred.pixels.slice(3)).not.toEqual(original.pixels.slice(3));
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect((await exportPng("Save", 4)).pixels).toEqual(mosaic.pixels);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect((await exportPng("Copy", 5)).pixels).toEqual(original.pixels);
  let signature = original.signature, count = 5;
  for (const label of ["Ellipse", "Line", "Arrow", "Highlighter", "Text", "Step number"]) {
    const tool = page.getByRole("button", { name: label, exact: true });
    await tool.click();
    expect(await tool.getAttribute("aria-pressed")).toBe("true");
    if (label === "Text") await page.getByRole("textbox", { name: "Annotation text" }).fill("Check this");
    // Existing strokes now own a drag that starts on them. Give each new shape its own origin.
    await drag(label === "Arrow" ? 0.87 : label === "Step number" ? 0.09 : 0.22, 0.76);
    const edited = await exportPng("Copy", ++count);
    expect(edited.signature).not.toBe(signature);
    signature = edited.signature;
  }
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect((await exportPng("Copy", ++count)).signature).not.toBe(signature);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  expect((await exportPng("Save", ++count)).signature).toBe(signature);
  await page.getByText("Analyze screenshot", { exact: true }).click();
  const language = page.getByRole("combobox", { name: "Translation language" });
  expect(await language.locator("option").count()).toBe(33);
  expect(await language.inputValue()).toBe("pt-BR");
  await language.focus();
  await page.keyboard.press("Escape");
  expect(await language.isVisible()).toBe(false);
  expect(await page.locator("#capture-task-actions summary").evaluate(control => control === document.activeElement)).toBe(true);
  expect(await evidence()).toHaveLength(count);
  await page.getByText("Analyze screenshot", { exact: true }).click();
  expect(await exportPng("Translate", ++count)).toMatchObject({ action: "translate", language: "pt-BR", signature });
  await language.selectOption("ar");
  await page.getByText("Could not save the translation language. Try again.", { exact: true }).waitFor();
  expect(await language.inputValue()).toBe("pt-BR");
  await page.evaluate(() => (Reflect.get(window, "importedScreenshotTarget") as () => void)());
  expect(await language.inputValue()).toBe("zh-TW");
  expect(await exportPng("Translate", ++count)).toMatchObject({ action: "translate", language: "zh-TW", signature });
  await language.selectOption("ui");
  expect(await exportPng("Translate", ++count)).toMatchObject({ action: "translate", language: "en", signature });
  await language.selectOption("de");
  expect(await exportPng("Translate", ++count)).toMatchObject({ action: "translate", language: "de", signature });
  expect(await exportPng("Ask in a new task", ++count)).toMatchObject({ action: "ask", signature });
  expect((await evidence()).at(-1)?.language).toBeUndefined();
  expect(await exportPng("Explain", ++count)).toMatchObject({ action: "explain", signature });
  expect(await exportPng("Extract text", ++count)).toMatchObject({ action: "extract", signature });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const [key, action] of [["Control+c", "copy"], ["Enter", "copy"], ["Control+s", "save"], ["Control+t", "pin"]] as const) {
    await page.keyboard.press(key);
    await expect.poll(async () => (await evidence()).length).toBe(++count);
    expect((await evidence()).at(-1)).toMatchObject({ action, signature });
  }
  await page.keyboard.press("Escape");
  expect(await evidence()).toHaveLength(count);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await evidence()).at(-1)?.action).toBe("cancel");
});

mounted("samples original pixels on a scaled display, reuses the saved selection and copies colors without exporting", { timeout: 75_000 }, async () => {
  fixture = await RealPiSystemFixture.start({ webDirectory: directory! });
  browser = await chromium.launch({ executablePath: executable!, headless: true });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.addInitScript(() => {
    const source = document.createElement("canvas");
    source.width = 1600; source.height = 1200;
    const context = source.getContext("2d")!;
    context.fillStyle = "#0048ff";
    context.fillRect(0, 0, 1600, 1200);
    context.fillStyle = "#fcacd0";
    context.fillRect(600, 800, 1, 1);
    const results: unknown[] = [];
    const image = async (target: HTMLCanvasElement) => {
      const png = await new Promise<Blob>(resolve => target.toBlob(blob => resolve(blob!)));
      return { png: new Uint8Array(await png.arrayBuffer()), width: target.width, height: target.height };
    };
    Object.assign(window, { samplingCalls: results, jokoRegionCapture: {
      read: async () => ({ ...await image(source), locale: "en", dark: false, mode: "screen",
        windows: [
          { bounds: { left: 0.125, top: 0.25, right: 0.875, bottom: 0.75 },
            children: [{ left: 0.25, top: 0.25, right: 0.625, bottom: 0.5 }] },
          { bounds: { left: 0, top: 0.125, right: 0.75, bottom: 0.625 }, children: [] }
        ],
        lastRegion: { top: 0.25, left: 0.25, right: 0.75, bottom: 0.75 } }),
      onShortcutStop: () => () => {},
      copyColor: async (...args: unknown[]) => { results.push(args); },
      clear: async () => { results.push("clear"); return true; },
      select: async (area: { left: number; top: number; right: number; bottom: number }) => {
        results.push(area);
        const part = document.createElement("canvas");
        part.width = Math.round((area.right - area.left) * source.width);
        part.height = Math.round((area.bottom - area.top) * source.height);
        part.getContext("2d")!.drawImage(source, -area.left * source.width, -area.top * source.height);
        return image(part);
      }
    } });
  });
  const calls = () => page.evaluate(() => Reflect.get(window, "samplingCalls") as unknown[]);
  await page.goto(fixture.baseUrl + "/region-capture.html");
  await page.locator("#last-region").waitFor();
  await page.mouse.move(300, 400);
  await expect.poll(() => page.locator("#pixel-value").textContent()).toBe("#FCACD0");
  expect(await page.locator("#pixel-coordinates").textContent()).toBe("600, 800");
  await page.keyboard.press("c");
  await page.keyboard.press("Shift+c");
  expect(await calls()).toEqual([[600, 800, "hex"], [600, 800, "rgb"]]);
  await page.mouse.move(799, 599);
  await expect.poll(() => page.locator("#pixel-coordinates").textContent()).toBe("1598, 1198");
  const bounds = (await page.locator("#pixel-sampler").boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThan(799);
  expect(bounds.y + bounds.height).toBeLessThan(599);
  await page.keyboard.press("r");
  await page.locator("#edit-actions").waitFor();
  expect((await calls())[2]).toEqual({ top: 0.25, left: 0.25, right: 0.75, bottom: 0.75 });
  expect(await page.locator("#pixel-sampler").isVisible()).toBe(false);
  const target = (await page.locator("#capture").boundingBox())!;
  await page.getByRole("button", { name: "Rectangle", exact: true }).click();
  await page.mouse.move(target.x + 10, target.y + 10);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
  await page.mouse.up();
  await page.keyboard.press("c");
  expect((await calls()).at(-1)).toEqual([400, 300, "hex"]);
  const size = page.locator("#region-size");
  const ready = async () => {
    await page.locator('#view[data-region]:not([data-adjusting])').waitFor();
    return page.locator("#capture").evaluate((image: HTMLCanvasElement) => [image.width, image.height]);
  };
  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(ready).toEqual([801, 600]);
  expect(await size.textContent()).toBe("801 × 600");
  await page.keyboard.press("Shift+ArrowUp");
  await expect.poll(async () => { await ready(); return (await calls()).at(-1); })
    .toMatchObject({ top: 280 / 1200, bottom: 880 / 1200, left: 0.25, right: 1201 / 1600 });
  await page.keyboard.press("r");
  expect(await page.getByRole("button", { name: "Rectangle", exact: true }).getAttribute("aria-pressed")).toBe("false");
  await page.mouse.move(380, 250);
  await page.mouse.down();
  await page.mouse.move(415, 262, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => { await ready(); return (await calls()).at(-1); })
    .toMatchObject({ top: 304 / 1200, bottom: 904 / 1200, left: 470 / 1600, right: 1271 / 1600 });
  await page.mouse.move(235, 152);
  await page.mouse.down();
  await page.mouse.move(255, 170, { steps: 3 });
  await page.mouse.up();
  await expect.poll(ready).toEqual([761, 564]);
  await page.mouse.click(375, 260, { button: "right" });
  await page.locator("#last-region").waitFor();
  expect((await calls()).at(-1)).toBe("clear");
  await page.keyboard.press("Space");
  await expect.poll(ready).toEqual([1600, 1200]);
  expect(await page.locator("#undo").isDisabled()).toBe(true);
  const reselect = async () => {
    await page.locator("#reselect").click();
    await page.locator("#last-region").waitFor();
    await page.mouse.move(300, 240);
  };
  await reselect();
  await page.mouse.click(300, 240);
  await expect.poll(ready).toEqual([600, 300]);
  expect((await calls()).at(-1)).toEqual({ left: 0.25, top: 0.25, right: 0.625, bottom: 0.5 });
  await reselect();
  await page.mouse.wheel(0, -120);
  await page.mouse.move(302, 240);
  await page.keyboard.press("Enter");
  await expect.poll(ready).toEqual([1200, 600]);
  expect((await calls()).at(-1)).toEqual({ left: 0.125, top: 0.25, right: 0.875, bottom: 0.75 });
  await reselect();
  await page.mouse.down();
  await page.mouse.move(400, 290);
  await page.mouse.up();
  await expect.poll(ready).toEqual([200, 100]);
});

mounted("keeps pinned capture gestures and shortcuts separate from the selection controls", { timeout: 75_000 }, async () => {
  fixture = await RealPiSystemFixture.start({ webDirectory: directory! });
  browser = await chromium.launch({ executablePath: executable!, headless: true });
  const page = await browser.newPage({ viewport: { width: 400, height: 200 } });
  await page.addInitScript(() => {
    const source = document.createElement("canvas");
    source.width = 200; source.height = 100;
    const context = source.getContext("2d")!;
    context.fillStyle = "#ff9800"; context.fillRect(0, 0, 200, 100);
    const results: unknown[][] = [];
    const pin = { zoom: 1, opacity: 1, passThrough: false };
    let update: (state: typeof pin) => void = () => {};
    Object.assign(window, { pinResults: results, jokoRegionCapture: {
      read: async () => ({ png: new Uint8Array(await (await new Promise<Blob>(resolve => source.toBlob(blob => resolve(blob!)))).arrayBuffer()),
        width: 200, height: 100, locale: "en", dark: true, mode: "pin", platform: "linux", pin }),
      onShortcutStop: () => () => {},
      onPinChanged: (listener: typeof update) => { update = listener; return () => {}; },
      pin: async (action: string, value: unknown, x: number, y: number) => {
        results.push([action, value, x, y]);
        if (action === "menu") pin.passThrough = true;
        if (action === "unlock") pin.passThrough = false;
        if (action === "zoom") pin.zoom = 1.1;
        if (action === "reset") pin.zoom = 1;
        if (action === "opacity") pin.opacity = 0.9;
        update(pin);
        return true;
      },
      cancel: async () => { results.push(["cancel"]); }
    } });
  });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(fixture.baseUrl + "/region-capture.html");
  const calls = () => page.evaluate(() => Reflect.get(window, "pinResults") as unknown[][]);
  const names = async () => (await calls()).map(([action]) => action);
  await page.locator('[data-mode="pin"] #capture').waitFor();
  expect(await page.locator("#controls").isVisible()).toBe(false);
  await page.mouse.move(105, 45);
  await page.mouse.wheel(0, -100);
  await expect.poll(calls).toContainEqual(["zoom", 1, 105, 45]);
  await page.getByText("110%", { exact: true }).waitFor();
  await page.keyboard.press("0");
  await page.keyboard.down("Control");
  try { await page.mouse.wheel(0, 80); await expect.poll(names).toContain("opacity"); }
  finally { await page.keyboard.up("Control"); }
  expect(await page.locator("#capture").evaluate(canvas => getComputedStyle(canvas).opacity)).toBe("0.9");
  await page.mouse.down();
  await page.mouse.move(155, 75, { steps: 4 });
  await expect.poll(names).toContain("dragMove");
  await page.mouse.up();
  await page.mouse.click(155, 75, { button: "right" });
  const unlock = page.getByRole("button", { name: "Turn off click through" });
  await unlock.waitFor();
  await page.keyboard.press("Control+c");
  expect(await names()).not.toContain("copy");
  await unlock.click();
  await unlock.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+s");
  await page.mouse.dblclick(60, 40);
  expect(await names()).toEqual(expect.arrayContaining(["reset", "dragStart", "dragEnd", "menu", "unlock", "copy", "save", "cancel"]));
  expect(errors).toEqual([]);
});

async function openRecordingFixture() {
  fixture = await RealPiSystemFixture.start({ webDirectory: directory! });
  browser = await chromium.launch({ executablePath: executable!, headless: true });
  const page = await browser.newPage();
  await page.addInitScript(() => {
    const width = 160, height = 90;
    const selection = { left: 0, top: 0, right: 1, bottom: 1 };
    const feed = document.createElement("canvas");
    feed.width = width; feed.height = height;
    const writer = feed.getContext("2d")!;
    const draw = (origin: number) => {
      const pixels = writer.createImageData(width, height);
      for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
        const byte = (row * width + col) * 4, y = origin + row;
        pixels.data[byte] = (y * (y + 47) + col * 33) % 251;
        pixels.data[byte + 1] = (y * 19 + col * 13) % 253;
        pixels.data[byte + 2] = (y * y * 17 + col * 3) % 255;
        pixels.data[byte + 3] = 255;
      }
      writer.putImageData(pixels, 0, 0);
      writer.fillStyle = "#ff0000";
      writer.fillRect(0, 0, width, 10);
      writer.fillStyle = "#0000ff";
      writer.fillRect(0, height - 8, width, 8);
    };
    let frameOrigin = 0;
    draw(frameOrigin);
    const initial = async () => {
      const blob = await new Promise<Blob | null>(resolve => feed.toBlob(resolve, "image/png"));
      return { png: new Uint8Array(await blob!.arrayBuffer()), width, height };
    };
    const audioTracks: MediaStreamTrack[] = [];
    const evidence = { actions: [] as { action: string; data: number[] }[], modes: [] as string[], audioTracks, denied: "",
      moves: [] as [boolean, number, number][],
      draw: (origin: number) => { frameOrigin = origin; draw(origin); } };
    const action = async (name: string, bytes: Uint8Array) => {
      evidence.actions.push({ action: name, data: Array.from(bytes.subarray(0, 128)) });
      return true;
    };
    const audio = async () => {
      const synthesizer = new AudioContext();
      const destination = synthesizer.createMediaStreamDestination();
      const tone = synthesizer.createOscillator();
      tone.connect(destination);
      tone.start();
      await synthesizer.resume();
      const track = destination.stream.getAudioTracks()[0]!;
      audioTracks.push(track);
      return track;
    };
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getDisplayMedia: async (options: DisplayMediaStreamOptions) => {
        const stream = feed.captureStream(20);
        const track = stream.getVideoTracks()[0]!;
        const frames = window.setInterval(() => {
          if (track.readyState === "ended") window.clearInterval(frames);
          else draw(frameOrigin);
        }, 50);
        if (options.audio === true) stream.addTrack(await audio());
        return stream;
      },
      getUserMedia: async (options: MediaStreamConstraints) => {
        if (evidence.denied === "microphone") throw new Error("private diagnostic");
        return options.audio === true && options.video === false ? new MediaStream([await audio()]) : new MediaStream();
      }
    } });
    let preview: Uint8Array | undefined;
    Object.assign(window, { regionTest: evidence, jokoRegionCapture: {
      read: async () => ({ ...await initial(), mode: "screen", locale: "en", dark: false, attachAvailable: true }),
      select: initial, startLive: (mode: string) => {
        evidence.modes.push(mode);
        if (evidence.denied === "system") return { error: "systemAudioFailed" };
        return { selection, width, height, shortcutStops: false, autoScroll: mode === "scroll", scrollPreview: mode === "scroll" };
      },
      autoScroll: async (command: string) => {
        if (command === "step") evidence.draw(24);
        return true;
      },
      action, recordingAction: (name: string) => {
        if (!preview) throw new Error("Missing validated preview");
        return action(name, preview);
      },
      moveLive: async (expanded: boolean, x: number, y: number) => {
        evidence.moves.push([expanded, x, y]);
        return true;
      },
      showLive: async () => {}, pauseLive: async () => {}, endLive: async (keep: boolean, bytes?: Uint8Array) => {
        preview = keep ? bytes : undefined;
        if (keep && evidence.modes.at(-1) === "scroll" && (!bytes || new DataView(bytes.buffer).getUint32(20) !== 114)) {
          throw new Error("Missing composed scrolling PNG");
        }
        if (keep && evidence.modes.at(-1) === "scroll" && bytes) {
          const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
          const output = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = output.getContext("2d")!;
          context.drawImage(bitmap, 0, 0);
          bitmap.close();
          const data = context.getImageData(0, 0, width, output.height).data;
          for (let y = 0; y < output.height; y++) {
            let difference = 0;
            for (let x = 0; x < width; x++) {
              const i = (y * width + x) * 4;
              difference += data[i]! - data[i + 2]!;
            }
            if ((difference > 200 * width) !== (y < 10) || (difference < -200 * width) !== (y >= output.height - 8)) {
              throw new Error(`Duplicated or missing fixed bar at row ${y}`);
            }
          }
        }
      }, onShortcutStop: () => () => {}
    } });
  });
  const evidence = () => page.evaluate(() => {
    const state = Reflect.get(window, "regionTest");
    return { actions: state.actions, modes: state.modes, audioStates: (state.audioTracks as MediaStreamTrack[]).map(track => track.readyState) } as {
      actions: Array<{ action: string; data: number[] }>; modes: string[]; audioStates: string[];
    };
  });
  const open = async () => {
    await page.goto(`${fixture!.baseUrl}/region-capture.html`);
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
  };
  return { page, open, evidence };
}

mounted("identifies denied recording sources and preserves the clip when audio stops", { timeout: 60_000 }, async () => {
  const { page, open, evidence } = await openRecordingFixture();
  await open();
  await page.getByRole("combobox", { name: "Video format" }).selectOption("video");
  await page.getByText("Audio", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Microphone" }).check();
  await page.getByRole("checkbox", { name: "Computer audio" }).check();
  const record = page.getByRole("button", { name: "Record video", exact: true });
  const denied = async (value: string) => page.evaluate(source => { Reflect.get(window, "regionTest").denied = source; }, value);
  await denied("system");
  await record.click();
  await page.getByText("Computer audio unavailable. Check access or turn off computer audio.", { exact: true }).waitFor();
  expect((await evidence()).audioStates).toEqual([]);
  await denied("microphone");
  await record.click();
  await page.getByText("Microphone unavailable. Check access and the input device, or turn off the microphone.", { exact: true }).waitFor();
  expect((await evidence()).audioStates).toEqual(["ended"]);
  expect((await evidence()).actions).toEqual([]);
  await denied("");
  await record.click();
  await page.getByText("Recording · 1s", { exact: true }).waitFor();
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await pause.click();
  await page.setViewportSize({ width: 270, height: 71 });
  const checkStatus = async (label: string) => {
    expect(await page.locator("#live-status").evaluate(node => node.scrollWidth <= node.clientWidth
      && node.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true);
    const overflow = await page.locator("#controls button:visible").evaluateAll(buttons => buttons.flatMap(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      const text = range.getBoundingClientRect(), box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && text.left >= box.left + 2
        && text.right <= box.right - 2 ? [] : [button.id];
    }));
    expect(overflow).toEqual([]);
    if (!process.env.RUNNER_TEMP) return;
    const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "region-capture");
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: join(directory, label + "-270.png"), animations: "disabled" });
  };
  await denied("microphone");
  await resume.click();
  await page.getByText("Check microphone access.", { exact: true }).waitFor();
  await checkStatus("microphone-denied");
  expect(await resume.isEnabled()).toBe(true);
  expect((await evidence()).audioStates).toEqual(["ended", "ended", "ended", "ended"]);
  await denied("");
  await resume.click();
  await page.getByText("Recording · 2s", { exact: true }).waitFor();
  await page.evaluate(() => {
    const track = Reflect.get(window, "regionTest").audioTracks.at(-1) as MediaStreamTrack;
    track.stop();
    track.dispatchEvent(new Event("ended"));
  });
  await page.getByText("Audio lost. Finish this clip.", { exact: true }).waitFor();
  await checkStatus("audio-ended");
  expect(await resume.isDisabled()).toBe(true);
  expect((await evidence()).audioStates).toEqual(Array(6).fill("ended"));
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator("#playback").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(async () => (await evidence()).actions.length).toBe(1);
  expect(Buffer.from((await evidence()).actions[0]!.data).readUInt32BE(0)).toBe(0x1a45dfa3);
});

mounted("renders scrolling, looping GIF, WebM and seekable MP4 recordings from the packaged capture page", { timeout: 90_000 }, async () => {
  const { page, open, evidence } = await openRecordingFixture();
  await open();
  await page.getByRole("button", { name: "Scrolling capture" }).click();
  await page.getByText("Scroll within the selected area · 90 px").waitFor();
  await page.setViewportSize({ width: 320, height: 224 });
  const preview = page.getByRole("complementary", { name: "Scrolling capture preview" });
  const drawn = () => preview.locator("canvas").evaluate((canvas: HTMLCanvasElement) =>
    canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data.some((value, i) => i % 4 === 3 && value === 255));
  await expect.poll(drawn).toBe(true);
  await expect.poll(() => preview.evaluate(view => view.scrollTop > 0)).toBe(true);
  await preview.press("Home");
  await expect.poll(() => preview.evaluate(view => view.scrollTop)).toBe(0);
  await page.evaluate(() => Reflect.get(window, "regionTest").draw(24));
  await page.getByText("Scroll within the selected area · 114 px").waitFor();
  expect(await preview.evaluate(view => view.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await preview.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Attach to draft", exact: true }).click();
  await expect.poll(async () => (await evidence()).actions.at(-1)?.action).toBe("attach");
  expect(Buffer.from((await evidence()).actions[0]!.data).readUInt32BE(20)).toBe(114);
  await open();
  await page.getByRole("button", { name: "Scrolling capture" }).click();
  await page.getByText("Scroll within the selected area · 90 px").waitFor();
  const automatic = page.getByRole("button", { name: "Auto-scroll", exact: true });
  await automatic.click();
  await page.getByText("Scroll within the selected area · 114 px").waitFor();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  expect(await automatic.isDisabled()).toBe(true);
  expect(await automatic.getAttribute("aria-pressed")).toBe("false");
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  expect(await automatic.isEnabled()).toBe(true);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByText("160 × 114", { exact: true }).waitFor();
  const editor = page.locator("#capture");
  const zoom = (name: string) => page.getByRole("button", { name, exact: true }).click();
  expect(await page.locator("#fit-width").getAttribute("aria-pressed")).toBe("true");
  await zoom("Zoom in");
  expect(await editor.evaluate(canvas => canvas.getBoundingClientRect().width)).toBe(192);
  await zoom("Zoom out");
  await zoom("Fit image");
  expect(await page.locator("#fit-image").getAttribute("aria-pressed")).toBe("true");
  await zoom("Actual size");
  expect(await editor.evaluate(canvas => canvas.getBoundingClientRect().width)).toBe(160);
  await page.setViewportSize({ width: 800, height: 440 });
  for (let step = 0; step < 8; step++) await zoom("Zoom in");
  await expect.poll(() => page.locator("#stage").evaluate(stage => stage.scrollHeight > stage.clientHeight)).toBe(true);
  await page.locator("#stage").evaluate(stage => { stage.scrollTop = 90; });
  const anchored = () => editor.evaluate(canvas => {
    const bounds = canvas.getBoundingClientRect();
    return (300 - bounds.top) / bounds.height;
  });
  const anchor = await anchored();
  await editor.evaluate(canvas => canvas.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, clientX: 400, clientY: 300, deltaY: 100, bubbles: true })));
  expect(await anchored()).toBeCloseTo(anchor, 2);
  expect(await page.locator("#editor-scale").textContent()).toBe("364%");
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Attach to draft", exact: true }).click();
  await expect.poll(async () => (await evidence()).actions.at(-1)?.action).toBe("attach");
  expect(Buffer.from((await evidence()).actions[0]!.data).readUInt32BE(20)).toBe(114);

  for (const action of ["Copy", "Save"]) {
    await open();
    await page.getByRole("button", { name: "Scrolling capture" }).click();
    await page.getByText("Scroll within the selected area · 90 px").waitFor();
    await page.evaluate(() => Reflect.get(window, "regionTest").draw(-24));
    await page.getByText("Scroll within the selected area · 114 px").waitFor();
    await expect.poll(drawn).toBe(true);
    expect(await preview.evaluate(view => view.scrollTop)).toBe(0);
    await page.getByRole("button", { name: action, exact: true }).click();
    await expect.poll(async () => (await evidence()).actions.map(value => value.action)).toEqual([action.toLowerCase()]);
    expect(Buffer.from((await evidence()).actions[0]!.data).readUInt32BE(20)).toBe(114);
  }

  await open();
  await page.getByRole("button", { name: "GIF", exact: true }).click();
  await page.getByText("Starting in 3", { exact: true }).waitFor();
  expect(await page.getByRole("button", { name: "Finish", exact: true }).isDisabled()).toBe(true);
  await page.getByText("Recording · 1s", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await page.getByRole("img", { name: "Captured animation" }).waitFor();
  const firstUrl = await page.locator("#animation").getAttribute("src");
  await page.getByRole("button", { name: "Replay", exact: true }).click();
  expect(await page.locator("#animation").getAttribute("src")).not.toBe(firstUrl);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await evidence()).actions.length).toBe(1);
  const gif = Buffer.from((await evidence()).actions[0]!.data);
  expect(gif.toString("ascii", 0, 6)).toBe("GIF89a");
  expect(gif.readUInt16LE(6)).toBe(160);

  await open();
  await page.getByRole("combobox", { name: "Video format" }).selectOption("video");
  await page.getByText("Audio", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Microphone" }).check();
  await page.getByRole("checkbox", { name: "Computer audio" }).check();
  await page.getByRole("button", { name: "Record video", exact: true }).click();
  await page.getByText("Recording · 1s", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  const video = page.locator("#playback");
  await video.waitFor({ state: "visible" });
  await expect.poll(() => video.evaluate(node => {
    const duration = (node as HTMLVideoElement).duration;
    return Number.isFinite(duration) && duration > 0.5;
  })).toBe(true);
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(async () => (await evidence()).actions.length).toBe(1);
  expect(Buffer.from((await evidence()).actions[0]!.data).readUInt32BE(0)).toBe(0x1a45dfa3);
  expect((await evidence()).audioStates).toEqual(["ended", "ended"]);

  await open();
  expect(await page.getByRole("combobox", { name: "Video format" }).inputValue()).toBe("mp4");
  await page.getByText("Audio", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Microphone" }).check();
  await page.getByRole("checkbox", { name: "Computer audio" }).check();
  await page.getByRole("button", { name: "Record video", exact: true }).click();
  await page.getByText("Recording · 1s", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await evidence()).audioStates).toEqual(["ended", "ended"]);
  const grip = page.getByRole("button", { name: "Move recording controls" });
  const origin = await grip.boundingBox();
  await page.mouse.move(origin!.x + 10, origin!.y + 10);
  await page.mouse.down();
  await page.mouse.move(origin!.x + 42, origin!.y + 26);
  await page.mouse.up();
  expect(await page.evaluate(() => {
    const [expanded, x, y] = Reflect.get(window, "regionTest").moves.at(-1);
    return [expanded, x - window.screenX, y - window.screenY];
  })).toEqual([false, 32, 16]);
  const annotate = page.getByRole("button", { name: "Annotate", exact: true });
  await annotate.click();
  const frame = page.locator("#live-frame");
  await frame.waitFor({ state: "visible" });
  const bounds = await frame.boundingBox();
  const line = async (tool: string) => {
    await page.getByRole("button", { name: tool, exact: true }).click();
    await page.mouse.move(bounds!.x + 16, bounds!.y + 45);
    await page.mouse.down();
    await page.mouse.move(bounds!.x + 144, bounds!.y + (tool === "Rectangle" ? 65 : 45), { steps: 6 });
    await page.mouse.up();
  };
  const middle = () => frame.evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext("2d")!.getImageData(80, 44, 1, 1).data));
  const clean = await middle();
  for (const tool of ["Pen", "Rectangle"]) {
    await line(tool);
    expect(await middle()).toEqual([179, 58, 50, 255]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    expect(await middle()).toEqual(clean);
  }
  await line("Arrow");
  expect(await middle()).toEqual([179, 58, 50, 255]);
  await annotate.click();
  await frame.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(async () => (await evidence()).audioStates).toEqual(["ended", "ended", "live", "live"]);
  await page.getByText("Recording · 2s", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await video.waitFor({ state: "visible" });
  await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => clip.readyState >= 2 && Number.isFinite(clip.duration)
    && clip.duration > 1 && clip.seekable.length > 0 && clip.videoWidth === 160 && clip.videoHeight === 90)).toBe(true);
  await video.evaluate((clip: HTMLVideoElement) => { clip.currentTime = clip.duration / 2; });
  await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => !clip.seeking && clip.currentTime > 0.5)).toBe(true);
  await video.evaluate((clip: HTMLVideoElement) => { clip.pause(); clip.currentTime = clip.duration * 0.92; });
  await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => {
    if (clip.seeking || clip.readyState < 2) return 0;
    const context = new OffscreenCanvas(160, 90).getContext("2d")!;
    context.drawImage(clip, 0, 0);
    const pixels = context.getImageData(28, 44, 100, 2).data;
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i]! - pixels[i + 1]! > 75 && pixels[i]! - pixels[i + 2]! > 75) red++;
    }
    return red;
  })).toBeGreaterThan(150);
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByText("Copied", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  const completed = await evidence();
  expect(completed.modes).toEqual(["mp4"]);
  expect(completed.audioStates).toEqual(["ended", "ended", "ended", "ended"]);
  expect(completed.actions.map(row => row.action)).toEqual(["copy", "save"]);
  const mp4 = Buffer.from(completed.actions[0]!.data);
  expect(mp4.toString("ascii", 4, 8)).toBe("ftyp");
  expect(mp4.toString("ascii", mp4.readUInt32BE(0) + 4, mp4.readUInt32BE(0) + 8)).toBe("moov");
  expect(completed.actions[1]!.data).toEqual(completed.actions[0]!.data);
});
