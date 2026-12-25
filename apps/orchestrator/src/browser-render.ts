import { basename, extname, sep } from "node:path";
import { z } from "zod";
import {
  DocumentInputError, DocumentOutputError, DocumentPathError, PdfRenderError, PdfResourceError,
  prepareHtmlSnapshot, prepareDocumentOutput, type DocumentPathAuthorizer, publishDocumentOutput, RENDER_PDF_MAX_HTML_BYTES
} from "@joko/tool-document";
import { browserInlineImage, BrowserScreenshotError } from "./browser-inline-image.js";
import type { BridgeToolCallContext } from "./mcp-router.js";

const path = z.string().trim().min(1).max(4_096).refine(value => !value.includes("\0"));
const shotOptions = {
  viewport: z.strictObject({ width: z.int().min(100).max(3840), height: z.int().min(100).max(2400) }).optional(),
  deviceScaleFactor: z.number().min(1).max(3).optional(),
  fullPage: z.boolean().optional(),
  selector: z.string().trim().min(1).max(512).optional(),
  colorScheme: z.enum(["light", "dark"]).optional(),
  scrollY: z.int().min(0).max(100_000).optional(),
  waitMs: z.int().min(0).max(10_000).optional(),
  type: z.enum(["png", "jpeg"]).optional(),
  outPath: path.optional()
};
const shot = z.strictObject({ ...shotOptions, name: z.string().trim().min(1).max(64).optional() });
const onlyRender = z.strictObject({
  html: z.string().min(1).max(RENDER_PDF_MAX_HTML_BYTES).optional(),
  htmlPath: path.optional(),
  viewport: shotOptions.viewport,
  deviceScaleFactor: shotOptions.deviceScaleFactor,
  colorScheme: shotOptions.colorScheme,
  scrollY: shotOptions.scrollY,
  waitMs: shotOptions.waitMs,
  outPath: shotOptions.outPath,
  overwrite: z.boolean().optional(),
  shots: z.array(shot).min(1).max(3).optional()
});
const schema = onlyRender.extend({
  ...shotOptions,
  action: z.literal("render"),
  timeoutMs: z.int().positive().optional(),
  url: z.string().trim().min(1).max(8_192).optional()
});
export const renderFields = z.toJSONSchema(onlyRender).properties as Record<string, Record<string, unknown>>;
export function rejectRenderFields(input: Readonly<Record<string, unknown>>): void {
  if (Object.keys(renderFields).some(key => input[key] !== undefined)) {
    throw new Error("HTML sources, viewport, shot options and image outputs require action=render.");
  }
}

export const MAX_RENDER_PIXELS = 32_000_000;
export class BrowserRenderError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function invalid(message: string): never {
  throw new BrowserRenderError("BROWSER_RUNTIME_INVALID_REQUEST", message);
}

function previewUrl(raw: string): URL {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu.test(raw)) {
    invalid("Render a preview at localhost, 127.0.0.1 or [::1] without credentials. Use htmlPath for task files.");
  }
  return url;
}

function resolveShots(input: z.infer<typeof schema>) {
  if ([input.html, input.htmlPath, input.url].filter(value => value !== undefined).length !== 1) {
    invalid("Supply exactly one HTML source using html, htmlPath or a loopback url.");
  }
  if (input.shots && input.outPath) invalid("Set outPath on individual shots when using shots.");
  return (input.shots ?? [{}]).map(item => {
    const viewport = item.viewport ?? input.viewport ?? { width: 1280, height: 800 };
    const deviceScaleFactor = item.deviceScaleFactor ?? input.deviceScaleFactor ?? 1;
    const budgetScale = Math.max(deviceScaleFactor, Math.fround(deviceScaleFactor));
    if (Math.ceil(viewport.width * budgetScale) * Math.ceil(viewport.height * budgetScale) > MAX_RENDER_PIXELS) {
      invalid("Reduce the viewport or device scale to fit 32 million pixels.");
    }
    const selector = item.selector ?? input.selector;
    const fullPage = item.fullPage ?? input.fullPage ?? false;
    if (selector && fullPage) invalid("Use either a CSS selector or fullPage for each shot.");
    const type = item.type ?? input.type ?? "png";
    const outPath = item.outPath ?? input.outPath;
    if (outPath && !(type === "png" ? [".png"] : [".jpeg", ".jpg"]).includes(extname(outPath).toLowerCase())) {
      throw new BrowserRenderError("INVALID_EXTENSION", "Use a .png output for PNG or .jpeg/.jpg for JPEG.");
    }
    return {
      name: item.name, viewport, deviceScaleFactor, budgetScale, selector, fullPage, type, outPath,
      colorScheme: item.colorScheme ?? input.colorScheme, scrollY: item.scrollY ?? input.scrollY,
      waitMs: item.waitMs ?? input.waitMs ?? 0
    };
  });
}
export type BrowserRenderShot = ReturnType<typeof resolveShots>[number];
export type BrowserRenderSource = { html: string } | { url: URL };
export interface BrowserRenderHost {
  readonly taskRoot: (context: BridgeToolCallContext) => string;
  readonly capture: (source: BrowserRenderSource, shots: readonly BrowserRenderShot[], timeoutMs: number,
    signal?: AbortSignal) => Promise<{
    readonly fontsReady: boolean;
    readonly blockedRequests: number;
    readonly images: readonly {
      readonly buffer: Buffer;
      readonly width: number;
      readonly height: number;
      readonly truncated?: boolean;
      readonly contentSize?: { width: number; height: number };
    }[];
  }>;
}

function describeFailure(error: unknown) {
  if (error instanceof BrowserRenderError || error instanceof BrowserScreenshotError ||
      error instanceof DocumentInputError || error instanceof DocumentOutputError || error instanceof DocumentPathError ||
      error instanceof PdfRenderError || error instanceof PdfResourceError) {
    return { errorCode: error.code, message: error instanceof PdfResourceError ? error.hint : error.message };
  }
  return { errorCode: "BROWSER_RENDER_FAILED", message: "The isolated preview could not be rendered or saved." };
}

export async function renderBrowserPreview(
  input: Readonly<Record<string, unknown>>, host: BrowserRenderHost | undefined, context: BridgeToolCallContext | undefined,
  assertCurrent: () => void, signal?: AbortSignal
) {
  const savedShots: { index: number; saved: unknown }[] = [];
  try {
    const parsed = schema.safeParse(input);
    if (!parsed.success) invalid("Check the render arguments, shot count, viewport and output settings.");
    const args = parsed.data;
    const shots = resolveShots(args);
    const url = args.url ? previewUrl(args.url) : undefined;
    if (!host) throw new BrowserRenderError("BROWSER_RENDER_UNAVAILABLE", "This host has no isolated HTML renderer.");
    if (!context?.localProductScope) throw new BrowserRenderError("NO_SESSION_CONTEXT", "Render requires a local task.");
    const root = host.taskRoot(context);
    const approvals: Array<() => void> = [];
    const check = () => {
      signal?.throwIfAborted();
      context.assertCurrent?.();
      assertCurrent();
      for (const approval of approvals) approval();
      if (host.taskRoot(context) !== root) throw new BrowserRenderError("STALE_SCOPE", "The render task changed.");
    };
    const authorize = context.authorizeTaskPath;
    const authorizePath: DocumentPathAuthorizer | undefined = authorize && (async request => {
      check();
      const current = await authorize(request);
      approvals.push(current);
      check();
      return current;
    });
    const authorization = authorizePath ? { authorizePath } : {};
    check();
    const overwrite = args.overwrite ?? false;
    const outputs = new Map<number, Awaited<ReturnType<typeof prepareDocumentOutput>>>();
    const targets = new Set<string>();
    for (const [index, item] of shots.entries()) {
      if (!item.outPath) continue;
      const prepared = await prepareDocumentOutput(root, item.outPath, overwrite, signal, authorizePath);
      const key = process.platform === "win32" || process.platform === "darwin" ? prepared.path.normalize("NFC").toLowerCase() : prepared.path;
      if ([...targets].some(other => other === key || other.startsWith(key + sep) || key.startsWith(other + sep))) {
        invalid("Each shot needs a different output file.");
      }
      targets.add(key);
      outputs.set(index, prepared);
      check();
    }
    const source = url ? { url } : { html: await prepareHtmlSnapshot(args, root, signal, { forScreenshot: true, ...authorization }) };
    check();
    const result = await host.capture(source, shots, Math.min(60_000, Math.max(1000, args.timeoutMs ?? 30_000)), signal);
    check();
    if (result.images.length !== shots.length) throw new BrowserRenderError("BROWSER_RENDER_FAILED", "Incomplete capture.");
    const images = [];
    const summaries = [];
    const warnings = [];
    // Validate and compress the complete set before publishing any original.
    for (const [index, image] of result.images.entries()) {
      const item = shots[index]!;
      const inline = await browserInlineImage(image.buffer, item.type === "jpeg" ? "image/jpeg" : "image/png", 64 * 1024 * 1024, shots.length);
      check();
      images.push(inline.image);
      summaries.push({
        index, ...(item.name ? { name: item.name } : {}), ...inline.metadata,
        width: image.width, height: image.height, deviceScaleFactor: item.deviceScaleFactor,
        ...(image.contentSize ? { contentSize: image.contentSize } : {}),
        ...(image.truncated ? { truncated: true } : {})
      });
      if (image.truncated) warnings.push("Shot " + index + " was clipped. Use scrollY or selector for additional regions.");
    }
    for (const [index, prepared] of outputs) {
      check();
      const saved = await publishDocumentOutput({
        root, outPath: shots[index]!.outPath!, bytes: result.images[index]!.buffer, prepared, overwrite, ...authorization,
        assertCurrent: check, ...(signal ? { signal } : {})
      });
      const receipt = {
        path: saved.relativePath ?? basename(saved.path), bytes: saved.bytes, existingTarget: saved.existingTarget,
        ...(saved.relativePath ? { relativePath: saved.relativePath } : { outsideTask: true })
      };
      savedShots.push({ index, saved: receipt });
      Object.assign(summaries[index]!, { saved: receipt });
    }
    if (!result.fontsReady) warnings.push("Fonts were still loading. Check typography.");
    if (result.blockedRequests) warnings.push("The isolated preview blocked requests outside the preview origin.");
    check();
    return {
      ok: true as const, images, data: {
        fontsReady: result.fontsReady, shots: summaries,
        ...(result.blockedRequests ? { blockedRequests: result.blockedRequests } : {}),
        ...(warnings.length ? { warning: warnings.join(" ") } : {})
      }
    };
  } catch (error) {
    signal?.throwIfAborted();
    context?.assertCurrent?.();
    assertCurrent();
    return { ok: false as const, data: { ...describeFailure(error), ...(savedShots.length ? { savedShots } : {}) } };
  }
}
