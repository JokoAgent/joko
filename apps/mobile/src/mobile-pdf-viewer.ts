import { mobileRadius } from "./mobile-surface-style";
import { MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES } from "./network";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobilePdfBlockBytes, mobilePdfRangeThreshold, validPdfBlockHashes } from "./mobile-pdf-ranges";

export const mobilePdfViewerLimits = {
  maximumChunkBytes: mobilePdfBlockBytes,
  maximumPageCount: 20_000,
  maximumResidentCanvases: 6,
  pdfJsVersion: "5.7.284",
  cMapResourceCount: 169,
  standardFontResourceCount: 16
} as const;

export type MobilePdfRendererState = "ready" | "receiving" | "password" | "document" | "rendering" | "complete" | "error";
export type MobilePdfViewerState = MobilePdfRendererState | "suspended" | "recovering";

export interface MobilePdfViewerStatus {
  readonly type: "joko-pdf-viewer/status";
  readonly instanceId: string;
  readonly state: MobilePdfViewerState;
  readonly pageCount: number;
  readonly currentPage: number;
  readonly renderedPages: number;
  readonly zoomPercent: number;
  readonly error: string | null;
  readonly canFind?: boolean;
  readonly findSequence?: number;
  readonly findOpen?: true;
}

export interface MobilePdfViewerAck {
  readonly type: "joko-pdf-viewer/ack";
  readonly instanceId: string;
  readonly command: "begin" | "chunk" | "commit";
  readonly index: number;
}

export interface MobilePdfRangeRequest {
  readonly type: "joko-pdf-viewer/range";
  readonly instanceId: string;
  readonly index: number;
  readonly block: number;
}

export interface MobilePdfReadingPosition {
  readonly page: number;
  readonly zoomPercent: number;
  readonly fitToWidth: boolean;
}

interface MobilePdfViewerPosition extends MobilePdfReadingPosition {
  readonly type: "joko-pdf-viewer/position";
  readonly instanceId: string;
}

interface MobilePdfFileSwipe {
  readonly type: "joko-pdf-viewer/file-swipe";
  readonly instanceId: string;
  readonly direction: "previous" | "next";
}

export type MobilePdfViewerMessage = MobilePdfViewerStatus | MobilePdfViewerAck | MobilePdfViewerPosition | MobilePdfRangeRequest | MobilePdfFileSwipe;

export interface MobilePdfJsRuntimeBundle {
  readonly version: string;
  readonly script: string;
  readonly scriptSha256Hex: string;
  readonly cMaps: Readonly<Record<string, string>>;
  readonly cMapByteSize: number;
  readonly cMapSha256Hex: string;
  readonly standardFonts: Readonly<Record<string, string>>;
  readonly standardFontByteSize: number;
  readonly standardFontSha256Hex: string;
}

export type MobilePdfViewerCommand =
  | { readonly command: "begin"; readonly byteSize: number; readonly sha256Hex: string; readonly rangeHashes?: readonly string[] }
  | { readonly command: "chunk"; readonly index: number; readonly offset: number; readonly base64: string }
  | { readonly command: "commit" }
  | { readonly command: "dispose" }
  | { readonly command: "find"; readonly sequence: number; readonly open: boolean }
  | { readonly command: "fit" | "zoom-in" | "zoom-out" | "page-previous" | "page-next" };

export function buildMobilePdfViewerCommand(instanceId: string, command: MobilePdfViewerCommand): string {
  const exactInstanceId = viewerInstanceId(instanceId);
  if (command.command === "begin") {
    if (!Number.isSafeInteger(command.byteSize) || command.byteSize < 64
      || command.byteSize > MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES
      || !validPdfBlockHashes(command.byteSize, command.rangeHashes)
      || !/^[0-9a-f]{64}$/u.test(command.sha256Hex)) throw new Error("The PDF transfer identity is invalid.");
    return JSON.stringify({ type: "joko-pdf-viewer/command", instanceId: exactInstanceId,
      command: "begin", byteSize: command.byteSize, sha256Hex: command.sha256Hex, rangeHashes: command.rangeHashes });
  }
  if (command.command === "chunk") {
    const maximumBase64 = Math.ceil(mobilePdfViewerLimits.maximumChunkBytes / 3) * 4;
    if (!Number.isSafeInteger(command.index) || command.index < 0 || command.index > 262_144
      || !Number.isSafeInteger(command.offset) || command.offset < 0
      || typeof command.base64 !== "string" || command.base64.length < 4
      || command.base64.length > maximumBase64 || command.base64.length % 4 !== 0
      || !/^[A-Za-z0-9+/]*={0,2}$/u.test(command.base64)) {
      throw new Error("The PDF transfer chunk is invalid.");
    }
    return JSON.stringify({ type: "joko-pdf-viewer/command", instanceId: exactInstanceId,
      command: "chunk", index: command.index, offset: command.offset, base64: command.base64 });
  }
  if (command.command === "find") {
    if (!Number.isSafeInteger(command.sequence) || command.sequence <= 0 || typeof command.open !== "boolean") {
      throw new Error("The PDF search request is invalid.");
    }
    return JSON.stringify({ type: "joko-pdf-viewer/command", instanceId: exactInstanceId,
      command: "find", sequence: command.sequence, open: command.open });
  }
  if (command.command !== "commit" && command.command !== "dispose" && command.command !== "fit"
    && command.command !== "zoom-in" && command.command !== "zoom-out"
    && command.command !== "page-previous" && command.command !== "page-next") {
    throw new Error("The PDF viewer command is invalid.");
  }
  return JSON.stringify({ type: "joko-pdf-viewer/command", instanceId: exactInstanceId, command: command.command });
}

export function parseMobilePdfViewerMessage(data: string, instanceId: string): MobilePdfViewerMessage | undefined {
  if (typeof data !== "string" || data.length < 2 || data.length > 8_192) return undefined;
  const exactInstanceId = viewerInstanceId(instanceId);
  try {
    const value = JSON.parse(data) as unknown;
    if (!plainObject(value) || value["instanceId"] !== exactInstanceId) return undefined;
    if (value["type"] === "joko-pdf-viewer/file-swipe") {
      if (!exactKeys(value, ["type", "instanceId", "direction"])
        || value["direction"] !== "previous" && value["direction"] !== "next") return undefined;
      return { type: "joko-pdf-viewer/file-swipe", instanceId: exactInstanceId, direction: value["direction"] };
    }
    if (value["type"] === "joko-pdf-viewer/range") {
      if (!exactKeys(value, ["type", "instanceId", "block", "index"])
        || !safeCount(value["index"], 262_144)
        || !safeCount(value["block"], Math.ceil(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES / mobilePdfBlockBytes) - 1)) return undefined;
      return { type: "joko-pdf-viewer/range", instanceId: exactInstanceId, block: value["block"] as number, index: value["index"] as number };
    }
    if (value["type"] === "joko-pdf-viewer/ack") {
      if (!exactKeys(value, ["type", "instanceId", "command", "index"])
        || !pdfAckCommand(value["command"]) || !Number.isSafeInteger(value["index"])
        || (value["index"] as number) < -1 || (value["index"] as number) > 262_144) return undefined;
      return { type: "joko-pdf-viewer/ack", instanceId: exactInstanceId,
        command: value["command"], index: value["index"] as number };
    }
    if (value["type"] === "joko-pdf-viewer/position") {
      const position = pdfReadingPosition(value["page"], value["zoomPercent"], value["fitToWidth"]);
      return position && exactKeys(value, ["type", "instanceId", "page", "zoomPercent", "fitToWidth"])
        ? { type: "joko-pdf-viewer/position", instanceId: exactInstanceId, ...position } : undefined;
    }
    if (value["type"] !== "joko-pdf-viewer/status"
      || !exactKeys(value, ["type", "instanceId", "state", "pageCount", "currentPage", "renderedPages", "zoomPercent", "error",
        ...(typeof value["canFind"] === "boolean" ? ["canFind"] : []),
        ...(value["findOpen"] === true && value["canFind"] === true && value["state"] !== "error"
          && typeof value["findSequence"] === "number" && Number(value["pageCount"]) > 0 ? ["findOpen"] : []),
        ...(safeCount(value["findSequence"], Number.MAX_SAFE_INTEGER) && value["findSequence"] > 0 ? ["findSequence"] : [])])
      || !pdfViewerState(value["state"]) || !safeCount(value["pageCount"], mobilePdfViewerLimits.maximumPageCount)
      || !safeCurrentPage(value["currentPage"], value["pageCount"] as number)
      || !safeCount(value["renderedPages"], value["pageCount"] as number)
      || !Number.isSafeInteger(value["zoomPercent"]) || (value["zoomPercent"] as number) < 25
      || (value["zoomPercent"] as number) > 500 || !viewerError(value["error"])) return undefined;
    return {
      type: "joko-pdf-viewer/status",
      instanceId: exactInstanceId,
      state: value["state"],
      pageCount: value["pageCount"] as number,
      currentPage: value["currentPage"] as number,
      renderedPages: value["renderedPages"] as number,
      zoomPercent: value["zoomPercent"] as number,
      error: value["error"],
      ...(typeof value["findSequence"] === "number" ? { findSequence: value["findSequence"] } : {}),
      ...(value["findOpen"] === true ? { findOpen: true } : {}),
      ...(value["canFind"] === true ? { canFind: true } : {})
    };
  } catch {
    return undefined;
  }
}

export function buildMobilePdfViewerHtml({
  instanceId,
  locale,
  title,
  background,
  surface,
  ink,
  muted,
  accent,
  border,
  resumeAt
}: {
  readonly instanceId: string;
  readonly locale: MobileSupportedLocale;
  readonly title: string;
  readonly background: string;
  readonly surface: string;
  readonly ink: string;
  readonly muted: string;
  readonly accent: string;
  readonly border: string;
  readonly resumeAt?: MobilePdfReadingPosition;
}, runtime: MobilePdfJsRuntimeBundle): string {
  const exactInstanceId = viewerInstanceId(instanceId);
  const exactTitle = boundedText(title, 512) || mobileMessage(locale, "preview.pdfTitle");
  const initialPosition = pdfReadingPosition(resumeAt?.page, resumeAt?.zoomPercent, resumeAt?.fitToWidth)
    ?? { page: 1, zoomPercent: 100, fitToWidth: true };
  assertRuntimeBundle(runtime);
  const cMaps = JSON.stringify(runtime.cMaps);
  const standardFonts = JSON.stringify(runtime.standardFonts);
  const labels = {
    error: mobileMessage(locale, "preview.pdfError"),
    matches: mobileMessage(locale, "preview.pdfMatches", { pages: "{pages}" }),
    incorrectPassword: mobileMessage(locale, "preview.pdfIncorrectPassword"),
    renderedPage: mobileMessage(locale, "preview.pdfRenderedPage", { page: "{page}", pages: "{pages}" }),
    page: mobileMessage(locale, "preview.pdfPage", { page: "{page}", pages: "{pages}" }),
    pageLink: mobileMessage(locale, "preview.pdfPageLink"),
    pageError: mobileMessage(locale, "preview.pdfPageError", { page: "{page}" })
  };
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; connect-src 'none'; font-src blob: data:; form-action 'none'; frame-src 'none'; img-src blob: data:; media-src 'none'; object-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'" />
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    html, body { background: ${cssColor(background)}; color: ${cssColor(ink)}; height: 100%; margin: 0; width: 100%; }
    body { display: flex; flex-direction: column; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; overflow: hidden; }
    form { align-items: center; background: ${cssColor(surface)}; border-bottom: 1px solid ${cssColor(border)}; display: flex; flex-wrap: wrap; gap: 6px; padding: 6px; }
    [hidden] { display: none !important; }
    form input { background: ${cssColor(background)}; border: 1px solid ${cssColor(border)}; border-radius: ${mobileRadius.control}px; color: inherit; flex: 1; font: inherit; min-height: 44px; min-width: 7em; padding: 6px; }
    form output:not(:empty) { flex-basis: 100%; }
    button { background: ${cssColor(background)}; border: 1px solid ${cssColor(border)}; border-radius: ${mobileRadius.control}px; color: ${cssColor(ink)}; font: inherit; font-weight: 650; min-height: 44px; min-width: 44px; padding: 8px 10px; }
    button:focus-visible { outline: 2px solid ${cssColor(accent)}; outline-offset: 1px; }
    #pages { align-items: flex-start; display: flex; flex: 1 1 auto; flex-direction: column; gap: 16px; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 16px; }
    .page { align-items: center; background: ${cssColor(surface)}; border: 1px solid ${cssColor(border)}; border-radius: ${mobileRadius.panel}px; display: flex; flex: 0 0 auto; justify-content: center; min-height: 320px; overflow: hidden; position: relative; width: min(100%, 760px); }
    .page { margin-inline: auto; }
    .page-label { color: ${cssColor(muted)}; font-size: 13px; left: 12px; pointer-events: none; position: absolute; top: 10px; z-index: 1; }
    .page-content { max-width: 100%; position: relative; -webkit-user-select: none; user-select: none; }
    .page-selection { inset: 0; pointer-events: none; position: absolute; transform-origin: top left; }
    .page-text {
      --scale-round-x: 1px;
      --scale-round-y: 1px;
      --min-font-size: 1;
      line-height: 1;
      position: absolute;
      text-align: initial;
      transform-origin: top left;
      -webkit-text-size-adjust: none;
      text-size-adjust: none;
      -webkit-user-select: text;
      user-select: text;
    }
    .page-text[data-main-rotation="90"] { transform: rotate(90deg) translateY(-100%); }
    .page-text[data-main-rotation="180"] { transform: rotate(180deg) translate(-100%, -100%); }
    .page-text[data-main-rotation="270"] { transform: rotate(270deg) translateX(-100%); }
    .page-text > span, .page-text > br {
      color: transparent;
      cursor: text;
      font-size: calc(var(--total-scale-factor) * var(--min-font-size) * var(--font-height, 0px));
      position: absolute;
      transform: rotate(var(--rotate, 0deg)) scaleX(var(--scale-x, 1)) scale(calc(1 / var(--min-font-size)));
      transform-origin: top left;
      white-space: pre;
    }
    .page-text > span { pointer-events: auto; -webkit-user-select: text; user-select: text; }
    .page-text ::selection { background: rgba(54, 112, 219, 0.32); color: transparent; }
    button.page-link { background: transparent; border: 0; border-radius: 0; min-height: 0; min-width: 0; padding: 0; position: absolute; z-index: 2; }
    canvas { display: block; max-width: 100%; pointer-events: none; -webkit-touch-callout: none; }
    .page-error { color: #b42318; max-width: 80%; text-align: center; }
  </style>
</head>
<body aria-label="${escapeHtml(exactTitle)}">
  <form id="find-form" role="search" hidden>
    <input id="find-text" type="search" autocomplete="off" aria-label="${escapeHtml(mobileMessage(locale, "preview.pdfFind"))}" />
    <button type="submit">${escapeHtml(mobileMessage(locale, "preview.pdfFind"))}</button>
    <button id="find-close" type="button">${escapeHtml(mobileMessage(locale, "common.close"))}</button>
    <output id="find-result" aria-live="polite"></output>
  </form>
  <form id="password-form" hidden>
    <input id="password-text" type="password" autocomplete="off" autocapitalize="none" aria-label="${escapeHtml(mobileMessage(locale, "preview.pdfPassword"))}" />
    <button type="submit">${escapeHtml(mobileMessage(locale, "common.open"))}</button>
    <output id="password-hint" aria-live="polite"></output>
  </form>
  <main id="pages" aria-label="${escapeHtml(mobileMessage(locale, "preview.pdfPagesOf", { title: exactTitle }))}"></main>
  <script>${runtime.script}</script>
  <script>
    (function () {
      'use strict';
      var instanceId = ${JSON.stringify(exactInstanceId)};
      var labels = ${JSON.stringify(labels)};
      var cMaps = ${cMaps};
      var standardFonts = ${standardFonts};
      var resourceCache = Object.create(null);
      var bytes = null;
      var ranges = null;
      var byteSize = 0;
      var expectedHash = '';
      var expectedChunk = 0;
      var received = 0;
      var disposed = false;
      var listeners = new window.AbortController();
      var listenerOptions = { signal: listeners.signal };
      var loadingTask = null;
      var pdfDocument = null;
      var textSelectionAllowed = false;
      var observer = null;
      var renderGeneration = 0;
      var linkRequest = 0;
      var renderTasks = new Map();
      var rendered = new Map();
      var textLayers = new WeakMap();
      var textLayerResizer = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
        entries.forEach(function (entry) {
          var selection = textLayers.get(entry.target);
          if (selection) sizeTextSelection(selection, entry.contentRect);
        });
      }) : null;
      var resident = [];
      var seen = new Set();
      var pageCount = 0;
      var currentPage = 0;
      var currentState = 'ready';
      var zoom = ${initialPosition.zoomPercent / 100};
      var fit = ${initialPosition.fitToWidth};
      var MIN_ZOOM = 0.5;
      var MAX_ZOOM = 5;
      var DOUBLE_TAP_ZOOM = 2;
      var lastPosition = '';
      var pages = document.getElementById('pages');
      var pageAreaWidth = 0;
      var findForm = document.getElementById('find-form');
      var findText = document.getElementById('find-text');
      var findResult = document.getElementById('find-result');
      var passwordForm = document.getElementById('password-form');
      var passwordText = document.getElementById('password-text');
      var passwordReply = null;
      var findGeneration = 0;
      var findSequence = 0;
      var findReader = null;
      var MAX_BYTES = ${MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES};
      var MAX_CHUNK = ${mobilePdfViewerLimits.maximumChunkBytes};
      var MAX_PAGES = ${mobilePdfViewerLimits.maximumPageCount};
      var MAX_RESIDENT = ${mobilePdfViewerLimits.maximumResidentCanvases};

      function post(value) {
        if (!disposed && window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
          window.ReactNativeWebView.postMessage(JSON.stringify(value));
        }
      }
      function text(template, values) {
        return Object.keys(values || {}).reduce(function (result, key) {
          return result.split('{' + key + '}').join(String(values[key]));
        }, template);
      }
      function cleanError(_) {
        return labels.error;
      }
      function emit(state, error) {
        currentState = state;
        var zoomPercent = Math.round(zoom * 100);
        if (currentPage > 0 && state !== 'error') {
          var position = String(currentPage) + ':' + String(zoomPercent) + ':' + String(fit);
          if (position !== lastPosition) {
            lastPosition = position;
            post({ type: 'joko-pdf-viewer/position', instanceId: instanceId,
              page: currentPage, zoomPercent: zoomPercent, fitToWidth: fit });
          }
        }
        post({ type: 'joko-pdf-viewer/status', instanceId: instanceId, state: state,
          pageCount: pageCount, currentPage: currentPage, renderedPages: seen.size,
          zoomPercent: zoomPercent, canFind: textSelectionAllowed && pageCount > 0,
          findSequence: findSequence || undefined,
          findOpen: findSequence && !findForm.hidden && state !== 'error' && textSelectionAllowed && pageCount > 0 ? true : undefined,
          error: state === 'error' ? cleanError(error) : null });
      }
      function ack(command, index) {
        post({ type: 'joko-pdf-viewer/ack', instanceId: instanceId, command: command, index: index });
      }
      function exactKeys(value, expected) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        var keys = Object.keys(value).sort(); expected = expected.slice().sort();
        return keys.length === expected.length && keys.every(function (key, index) { return key === expected[index]; });
      }
      function parseCommand(data) {
        if (typeof data !== 'string' || data.length < 2 || data.length > 180000) return null;
        try {
          var value = JSON.parse(data);
          if (!value || value.type !== 'joko-pdf-viewer/command' || value.instanceId !== instanceId) return null;
          if (value.command === 'begin' && Number.isSafeInteger(value.byteSize) && value.byteSize >= 64 && value.byteSize <= MAX_BYTES
            && typeof value.sha256Hex === 'string' && /^[0-9a-f]{64}$/.test(value.sha256Hex)) {
            var keys = ['type','instanceId','command','byteSize','sha256Hex'];
            if (value.byteSize > ${mobilePdfRangeThreshold}) {
              keys.push('rangeHashes');
              if (!Array.isArray(value.rangeHashes) || value.rangeHashes.length !== Math.ceil(value.byteSize / MAX_CHUNK)
                || !value.rangeHashes.every(function (hash) { return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash); })) return null;
            }
            if (exactKeys(value, keys)) return value;
          }
          if (value.command === 'chunk' && exactKeys(value, ['type','instanceId','command','index','offset','base64'])
            && Number.isSafeInteger(value.index) && value.index >= 0 && value.index <= 262144
            && Number.isSafeInteger(value.offset) && value.offset >= 0 && typeof value.base64 === 'string'
            && value.base64.length >= 4 && value.base64.length <= Math.ceil(MAX_CHUNK / 3) * 4
            && value.base64.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value.base64)) return value;
          if (value.command === 'find' && exactKeys(value, ['type','instanceId','command','sequence','open'])
            && typeof value.open === 'boolean' && Number.isSafeInteger(value.sequence) && value.sequence > 0) return value;
          if ((value.command === 'commit' || value.command === 'dispose' || value.command === 'fit'
            || value.command === 'zoom-in' || value.command === 'zoom-out'
            || value.command === 'page-previous' || value.command === 'page-next')
            && exactKeys(value, ['type','instanceId','command'])) return value;
        } catch (_) {}
        return null;
      }
      function decodeBase64(value, maximum) {
        var binary = atob(value);
        if (binary.length < 1 || binary.length > maximum) throw new Error('The PDF base64 payload is outside its byte budget.');
        var output = new Uint8Array(binary.length);
        for (var index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
        return output;
      }
      function embeddedBytes(kind, filename) {
        if (typeof filename !== 'string' || filename.length < 1 || filename.length > 128
          || filename.indexOf('/') >= 0 || filename.indexOf('\\\\') >= 0) return null;
        var source = kind === 'cMapUrl' ? cMaps : kind === 'standardFontDataUrl' ? standardFonts : null;
        if (!source || !Object.prototype.hasOwnProperty.call(source, filename)) return null;
        var cacheKey = kind + ':' + filename;
        if (resourceCache[cacheKey]) return resourceCache[cacheKey];
        var decoded = decodeBase64(source[filename], 262144);
        resourceCache[cacheKey] = decoded;
        return decoded;
      }
      function EmbeddedBinaryDataFactory() {}
      EmbeddedBinaryDataFactory.prototype.fetch = async function (request) {
        var value = embeddedBytes(request && request.kind, request && request.filename);
        if (!value) throw new Error('The requested embedded PDF resource is unavailable.');
        return value;
      };

      function rotateRight(value, count) { return (value >>> count) | (value << (32 - count)); }
      function fallbackSha256(data) {
        var constants = [
          0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
          0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
          0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
          0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
          0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
          0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
          0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
          0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
        ];
        var state = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
        var paddedLength = Math.ceil((data.length + 9) / 64) * 64;
        var padded = new Uint8Array(paddedLength); padded.set(data); padded[data.length] = 0x80;
        var view = new DataView(padded.buffer); var bitLength = data.length * 8;
        view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
        view.setUint32(paddedLength - 4, bitLength >>> 0);
        var words = new Uint32Array(64);
        for (var offset = 0; offset < paddedLength; offset += 64) {
          for (var word = 0; word < 16; word += 1) words[word] = view.getUint32(offset + word * 4);
          for (var expand = 16; expand < 64; expand += 1) {
            var s0 = rotateRight(words[expand - 15], 7) ^ rotateRight(words[expand - 15], 18) ^ (words[expand - 15] >>> 3);
            var s1 = rotateRight(words[expand - 2], 17) ^ rotateRight(words[expand - 2], 19) ^ (words[expand - 2] >>> 10);
            words[expand] = (words[expand - 16] + s0 + words[expand - 7] + s1) >>> 0;
          }
          var a=state[0],b=state[1],c=state[2],d=state[3],e=state[4],f=state[5],g=state[6],h=state[7];
          for (var round = 0; round < 64; round += 1) {
            var upper = rotateRight(e,6) ^ rotateRight(e,11) ^ rotateRight(e,25);
            var choose = (e & f) ^ (~e & g);
            var temporary1 = (h + upper + choose + constants[round] + words[round]) >>> 0;
            var lower = rotateRight(a,2) ^ rotateRight(a,13) ^ rotateRight(a,22);
            var majority = (a & b) ^ (a & c) ^ (b & c);
            var temporary2 = (lower + majority) >>> 0;
            h=g;g=f;f=e;e=(d+temporary1)>>>0;d=c;c=b;b=a;a=(temporary1+temporary2)>>>0;
          }
          state[0]=(state[0]+a)>>>0;state[1]=(state[1]+b)>>>0;state[2]=(state[2]+c)>>>0;state[3]=(state[3]+d)>>>0;
          state[4]=(state[4]+e)>>>0;state[5]=(state[5]+f)>>>0;state[6]=(state[6]+g)>>>0;state[7]=(state[7]+h)>>>0;
        }
        return state.map(function (value) { return value.toString(16).padStart(8,'0'); }).join('');
      }
      async function sha256(data) {
        if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
          try {
            var digest = new Uint8Array(await window.crypto.subtle.digest('SHA-256', data));
            return Array.from(digest).map(function (value) { return value.toString(16).padStart(2,'0'); }).join('');
          } catch (_) {}
        }
        return fallbackSha256(data);
      }

      function visible(section) {
        var root = pages.getBoundingClientRect(); var rect = section.getBoundingClientRect();
        return rect.bottom >= root.top - root.height && rect.top <= root.bottom + root.height;
      }
      function removePageContent(content) {
        if (!content) return;
        var selection = textLayers.get(content);
        if (selection) {
          textLayers.delete(content);
          if (textLayerResizer) textLayerResizer.unobserve(content);
          if (!selection.ready) selection.layer.cancel();
        }
        var canvas = content.querySelector('canvas');
        if (canvas) { canvas.width = 1; canvas.height = 1; }
        content.remove();
      }
      function touchResident(pageNumber) {
        resident = resident.filter(function (value) { return value !== pageNumber; }); resident.push(pageNumber);
        while (resident.length > MAX_RESIDENT) {
          var index = resident.findIndex(function (number) {
            var section = document.getElementById('page-' + String(number));
            return !section || !visible(section);
          });
          if (index < 0) index = 0;
          var retired = resident.splice(index, 1)[0];
          var retiredSection = document.getElementById('page-' + String(retired));
          if (retiredSection) removePageContent(retiredSection.querySelector('.page-content'));
          rendered.get(retired)?.release(); rendered.delete(retired);
        }
      }
      var activeDraws = 0;
      var pageUses = new Map();
      function holdPage(page) {
        pageUses.set(page, (pageUses.get(page) || 0) + 1);
        return function () {
          var count = pageUses.get(page) || 0;
          if (count > 1) { pageUses.set(page, count - 1); return; }
          pageUses.delete(page);
          try { page.cleanup?.(); } catch (_) {}
        };
      }
      function cancelPageRender(holder) {
        holder.cancelled = true; holder.cancel();
        if (!holder.running) {
          if (renderTasks.get(holder.number) === holder) renderTasks.delete(holder.number);
          holder.resolve(undefined);
        }
      }
      function pumpPageRenders() {
        for (const holder of renderTasks.values()) {
          if (activeDraws >= 2) break;
          if (holder.running) continue;
          if (disposed || holder.generation !== renderGeneration || (!holder.force && !visible(holder.section))) {
            cancelPageRender(holder); continue;
          }
          startPageRender(holder);
        }
      }
      function startPageRender(holder) {
        holder.running = true; activeDraws++;
        void drawPage(holder.number, holder.section, holder, holder.generation).then(holder.resolve, function () { holder.resolve(undefined); }).finally(function () {
          activeDraws--;
          if (renderTasks.get(holder.number) === holder) renderTasks.delete(holder.number);
          pumpPageRenders();
        });
      }
      function renderPage(pageNumber, force) {
        if (disposed || !pdfDocument) return;
        var active = renderTasks.get(pageNumber);
        if (active && !active.cancelled) { active.force ||= force; return active.result; }
        if (rendered.has(pageNumber)) return rendered.get(pageNumber);
        var section = document.getElementById('page-' + String(pageNumber)); if (!section) return;
        var holder = { number: pageNumber, section: section, generation: renderGeneration, force: force, cancel: function () {} };
        holder.result = new Promise(function (resolve) { holder.resolve = resolve; });
        renderTasks.set(pageNumber, holder); pumpPageRenders();
        return holder.result;
      }
      async function drawPage(pageNumber, section, holder, generation) {
        var release, retained = false, content;
        var current = function () { return !disposed && generation === renderGeneration && !holder.cancelled
          && (holder.force || visible(section)); };
        try {
          var page = await pdfDocument.getPage(pageNumber); release = holdPage(page);
          if (!current()) return;
          var base = page.getViewport({ scale: 1 });
          var available = Math.max(240, pages.clientWidth - 34);
          var fittedScale = Math.min(2.5, Math.max(0.05, available / Math.max(1, base.width)));
          var scale = fittedScale * zoom;
          var viewport = page.getViewport({ scale: scale });
          var dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
          var pixelWidth = Math.ceil(viewport.width * dpr); var pixelHeight = Math.ceil(viewport.height * dpr);
          var safety = Math.min(1, 4096 / Math.max(pixelWidth, pixelHeight), Math.sqrt(16777216 / Math.max(1, pixelWidth * pixelHeight)));
          if (safety < 1) { scale *= safety; viewport = page.getViewport({ scale: scale }); pixelWidth = Math.ceil(viewport.width * dpr); pixelHeight = Math.ceil(viewport.height * dpr); }
          removePageContent(section.querySelector('.page-content'));
          var error = section.querySelector('.page-error'); if (error) error.remove();
          var canvas = document.createElement('canvas'); canvas.width = pixelWidth; canvas.height = pixelHeight;
          canvas.style.width = String(Math.ceil(viewport.width)) + 'px'; canvas.style.height = String(Math.ceil(viewport.height)) + 'px';
          canvas.setAttribute('aria-label', text(labels.renderedPage, { page: pageNumber, pages: pageCount }));
          content = document.createElement('div'); content.className = 'page-content'; content.appendChild(canvas);
          section.style.width = String(Math.ceil(viewport.width) + 2) + 'px';
          section.style.height = String(Math.ceil(viewport.height) + 2) + 'px'; section.appendChild(content);
          var context = canvas.getContext('2d', { alpha: false }); if (!context) throw new Error('Canvas rendering is unavailable.');
          var task = page.render({ canvasContext: context, viewport: viewport, transform: dpr === 1 ? null : [dpr,0,0,dpr,0,0] });
          holder.cancel = function () { try { task.cancel(); } catch (_) {} };
          await task.promise; if (!current()) return;
          var drawing = { canvas: canvas, viewport: viewport, view: page.view, scale: scale, release: release };
          retained = true;
          rendered.set(pageNumber, drawing); seen.add(pageNumber); touchResident(pageNumber);
          emit(seen.size === pageCount ? 'complete' : 'rendering', null);
          void Promise.allSettled([
            textSelectionAllowed ? renderPageText(page, content, viewport) : undefined,
            renderPageLinks(page, content, viewport, generation)
          ]).finally(holdPage(page));
          return drawing;
        } catch (error) {
          if (!current() || (error && error.name === 'RenderingCancelledException')) return;
          var message = document.createElement('p'); message.className = 'page-error'; message.setAttribute('role','alert');
          message.textContent = text(labels.pageError, { page: pageNumber }); section.appendChild(message);
          emit('error', error);
        } finally {
          if (!retained) { removePageContent(content); release?.(); }
        }
      }
      function sizeTextSelection(selection, rect) {
        if (rect.width <= 0 || rect.height <= 0) return;
        selection.overlay.style.transform = 'scale(' + (rect.width / selection.viewport.width)
          + ', ' + (rect.height / selection.viewport.height) + ')';
      }
      async function renderPageText(page, content, viewport) {
        if (!content.isConnected) return;
        var overlay = document.createElement('div'); overlay.className = 'page-selection';
        var text = document.createElement('div'); text.className = 'page-text';
        text.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
        overlay.appendChild(text);
        var layer = new window.pdfjsLib.TextLayer({ container: text, viewport: viewport,
          textContentSource: page.streamTextContent() });
        var selection = { layer: layer, overlay: overlay, viewport: viewport, ready: false };
        textLayers.set(content, selection);
        try {
          await layer.render();
          if (!content.isConnected || layer.textDivs.length === 0) return;
          selection.ready = true;
          content.appendChild(overlay);
          sizeTextSelection(selection, content.getBoundingClientRect());
          if (textLayerResizer) textLayerResizer.observe(content);
        } finally {
          if (!selection.ready) textLayers.delete(content);
        }
      }
      async function renderPageLinks(page, content, viewport, generation) {
        var annotations = await page.getAnnotations({ intent: 'display' });
        if (disposed || generation !== renderGeneration || !content.isConnected) return;
        for (const annotation of annotations.slice(0, 256)) {
          const dest = annotation.dest;
          const ref = Array.isArray(dest) ? dest[0] : null;
          if (annotation.annotationType !== window.pdfjsLib.AnnotationType.LINK || annotation.url || annotation.unsafeUrl
            || !ref || !Number.isSafeInteger(ref.num) || ref.num < 1 || !Number.isSafeInteger(ref.gen) || ref.gen < 0
            || dest.length !== 5 || dest[1]?.name !== 'XYZ' || !dest.slice(2).every(function (value) { return value === null || Number.isFinite(value); })
            || !Array.isArray(annotation.rect) || annotation.rect.length !== 4 || !annotation.rect.every(Number.isFinite)) continue;
          var rect = viewport.convertToViewportRectangle(annotation.rect);
          var left = Math.max(0, Math.min(rect[0], rect[2])); var right = Math.min(viewport.width, Math.max(rect[0], rect[2]));
          var top = Math.max(0, Math.min(rect[1], rect[3])); var bottom = Math.min(viewport.height, Math.max(rect[1], rect[3]));
          if (!(right > left && bottom > top)) continue;
          const link = document.createElement('button'); link.className = 'page-link'; link.type = 'button';
          link.setAttribute('role', 'link'); link.setAttribute('aria-label', labels.pageLink);
          link.style.left = String(100 * left / viewport.width) + '%'; link.style.width = String(100 * (right - left) / viewport.width) + '%';
          link.style.top = String(100 * top / viewport.height) + '%'; link.style.height = String(100 * (bottom - top) / viewport.height) + '%';
          link.addEventListener('click', function () { void followPageLink(ref, dest, link, generation).catch(function () {}); });
          content.appendChild(link);
        }
      }
      async function followPageLink(ref, dest, link, generation) {
        if (disposed || generation !== renderGeneration || !link.isConnected) return;
        var request = ++linkRequest;
        function current() { return !disposed && generation === renderGeneration && request === linkRequest && link.isConnected; }
        var index = await pdfDocument.getPageIndex(ref);
        if (!current() || !Number.isSafeInteger(index) || index < 0 || index >= pageCount) return;
        var target = await renderPage(index + 1, true);
        if (!current() || !target || !target.canvas.isConnected) return;
        var viewport = target.viewport;
        var point = viewport.convertToViewportPoint(dest[2] ?? target.view[0], dest[3] ?? target.view[3]);
        var rect = target.canvas.getBoundingClientRect(); var root = pages.getBoundingClientRect();
        pages.scrollTo({ left: pages.scrollLeft + rect.left - root.left + Math.max(0, Math.min(viewport.width, point[0])) * rect.width / viewport.width,
          top: pages.scrollTop + rect.top - root.top + Math.max(0, Math.min(viewport.height, point[1])) * rect.height / viewport.height });
        currentPage = index + 1;
        emit(currentState, null);
      }
      function renderVisiblePages() {
        if (disposed || !pdfDocument) return;
        renderTasks.forEach(function (holder) { if (!holder.force && !visible(holder.section)) cancelPageRender(holder); });
        var visiblePages = Array.from(document.querySelectorAll('.page')).filter(visible);
        visiblePages.sort(function (a, b) { return Math.abs(Number(a.dataset.page) - currentPage) - Math.abs(Number(b.dataset.page) - currentPage); });
        for (const section of visiblePages.slice(0, MAX_RESIDENT)) void renderPage(Number(section.dataset.page));
      }
      function updateCurrentPage() {
        if (!pageCount) return;
        var bounds = pages.getBoundingClientRect();
        var target = Math.max(bounds.top, Math.min(bounds.bottom, bounds.top + bounds.height * 0.35));
        var bestPage = currentPage || 1;
        var bestDistance = Number.POSITIVE_INFINITY;
        document.querySelectorAll('.page').forEach(function (section) {
          var rect = section.getBoundingClientRect();
          var distance = Math.abs((rect.top + rect.bottom) / 2 - target);
          if (distance < bestDistance) { bestDistance = distance; bestPage = Number(section.dataset.page); }
        });
        if (bestPage !== currentPage) { currentPage = bestPage; emit(currentState, null); }
      }
      function resetRenderedPages() {
        renderGeneration += 1; renderTasks.forEach(cancelPageRender); renderTasks.clear();
        rendered.forEach(function (drawing) { drawing.release(); }); rendered.clear(); seen.clear(); resident = [];
        document.querySelectorAll('.page-content').forEach(removePageContent);
        document.querySelectorAll('.page').forEach(function (section) { section.style.removeProperty('width'); });
        renderVisiblePages(); emit(seen.size === pageCount ? 'complete' : 'rendering', null);
      }
      function refitOnResize() {
        var width = pages.clientWidth;
        if (!width || width === pageAreaWidth) return;
        pageAreaWidth = width;
        resetRenderedPages();
      }
      function readingAnchor(target, x, y) {
        var section = target.closest?.('.page');
        var number = Number(section?.dataset.page), drawing = rendered.get(number);
        if (!drawing || !drawing.canvas.isConnected) return null;
        var rect = drawing.canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return { section: section, number: number, zoom: zoom, scale: drawing.scale, x: x, y: y,
          rx: Math.max(0, Math.min(1, (x - rect.left) / rect.width)),
          ry: Math.max(0, Math.min(1, (y - rect.top) / rect.height)) };
      }
      function zoomAt(anchor, nextZoom, toFit, x, y) {
        var request = ++linkRequest;
        zoom = toFit ? 1 : Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextZoom * 100) / 100)); fit = toFit;
        resetRenderedPages();
        var generation = renderGeneration;
        void Promise.resolve(renderPage(anchor.number, true)).then(function (drawing) {
          if (disposed || generation !== renderGeneration || request !== linkRequest || !drawing?.canvas.isConnected) return;
          var rect = drawing.canvas.getBoundingClientRect();
          pages.scrollTo({ left: pages.scrollLeft + rect.left + anchor.rx * rect.width - x,
            top: pages.scrollTop + rect.top + anchor.ry * rect.height - y });
          currentPage = anchor.number; emit(currentState, null);
        }).catch(function () {});
      }
      var pinch = null, tap = null, previousTap = null;
      function distance(a, b) { return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
      var fileSwipe = null;
      function canSwipeFile() {
        return !disposed && pdfDocument && zoom <= 1 && passwordForm.hidden && !passwordReply
          && findForm.hidden && !pinch && pages.scrollWidth <= pages.clientWidth + 1
          && (window.visualViewport?.scale || 1) <= 1 && window.getSelection()?.isCollapsed !== false;
      }
      function trackFileSwipe(touch, time) {
        if (!fileSwipe || !touch || touch.identifier !== fileSwipe.id || !canSwipeFile()) { fileSwipe = null; return; }
        var dx = touch.clientX - fileSwipe.x, dy = touch.clientY - fileSwipe.y;
        if (!fileSwipe.horizontal) {
          if (Math.abs(dy) > 8 || time - fileSwipe.time > 500) { fileSwipe = null; return; }
          if (Math.abs(dx) > 16) fileSwipe.horizontal = true;
        }
      }
      function cancelGesture() {
        if (pinch) pinch.anchor.section.style.transform = '';
        pinch = null; tap = null; previousTap = null; fileSwipe = null;
      }
      pages.addEventListener('touchstart', function (event) {
        if (disposed || !pdfDocument || event.target.closest?.('button, input')) { cancelGesture(); return; }
        var fingers = event.touches, a = fingers[0], b = fingers[1];
        if (fingers.length === 2) {
          var x = (a.clientX + b.clientX) / 2, y = (a.clientY + b.clientY) / 2;
          var anchor = readingAnchor(event.target, x, y); cancelGesture();
          if (!anchor) return;
          pinch = { anchor: anchor, spread: Math.max(1, distance(a, b)), ratio: 1, x: x, y: y };
          anchor.section.style.transformOrigin = (anchor.rx * 100) + '% ' + (anchor.ry * 100) + '%';
          event.preventDefault();
        } else if (fingers.length === 1) {
          tap = { x: a.clientX, y: a.clientY, time: Date.now() };
          fileSwipe = canSwipeFile() && Number.isSafeInteger(a.identifier)
            ? { id: a.identifier, x: a.clientX, y: a.clientY, time: event.timeStamp, horizontal: false } : null;
        }
        else cancelGesture();
      }, { passive: false, signal: listeners.signal });
      pages.addEventListener('touchmove', function (event) {
        var a = event.touches[0], b = event.touches[1];
        if (event.touches.length === 1) trackFileSwipe(a, event.timeStamp);
        else fileSwipe = null;
        if (fileSwipe?.horizontal && event.cancelable) event.preventDefault();
        if (pinch && event.touches.length === 2) {
          event.preventDefault();
          pinch.ratio = Math.max(MIN_ZOOM / pinch.anchor.zoom, Math.min(MAX_ZOOM / pinch.anchor.zoom, distance(a, b) / pinch.spread));
          pinch.x = (a.clientX + b.clientX) / 2; pinch.y = (a.clientY + b.clientY) / 2;
          pinch.anchor.section.style.transform = 'translate(' + (pinch.x - pinch.anchor.x) + 'px,' +
            (pinch.y - pinch.anchor.y) + 'px) scale(' + pinch.ratio + ')';
        } else if (tap && a && Math.hypot(a.clientX - tap.x, a.clientY - tap.y) > 10) tap = null;
      }, { passive: false, signal: listeners.signal });
      pages.addEventListener('touchend', function (event) {
        if (fileSwipe) {
          var finger = !event.touches.length && event.changedTouches?.length === 1 ? event.changedTouches[0] : null;
          trackFileSwipe(finger, event.timeStamp);
          var swipe = fileSwipe; fileSwipe = null;
          if (swipe?.horizontal) {
            tap = null; previousTap = null;
            var dx = finger.clientX - swipe.x, dy = finger.clientY - swipe.y;
            var speed = Math.abs(dx) * 1000 / Math.max(1, event.timeStamp - swipe.time);
            if (Math.abs(dy) <= Math.abs(dx) / 2 && (Math.abs(dx) >= 56 || speed >= 500)) {
              post({ type: 'joko-pdf-viewer/file-swipe', instanceId: instanceId, direction: dx < 0 ? 'next' : 'previous' });
            }
            return;
          }
        }
        if (pinch && event.touches.length < 2) {
          var completed = pinch; cancelGesture();
          if (completed.ratio !== 1) zoomAt(completed.anchor, completed.anchor.zoom * completed.ratio, false, completed.x, completed.y);
          return;
        }
        if (!tap || event.touches.length) return;
        var end = Date.now(), point = tap; tap = null;
        if (end - point.time > 300 || window.getSelection()?.isCollapsed === false) { previousTap = null; return; }
        var anchor = readingAnchor(event.target, point.x, point.y);
        if (!anchor) { previousTap = null; return; }
        if (previousTap && previousTap.number === anchor.number && end - previousTap.time <= 300 &&
          Math.hypot(point.x - previousTap.x, point.y - previousTap.y) < 30) {
          event.preventDefault(); previousTap = null;
          var resetToFit = !fit || Math.abs(zoom - 1) > 0.01;
          zoomAt(anchor, resetToFit ? 1 : DOUBLE_TAP_ZOOM, resetToFit, point.x, point.y);
        } else previousTap = { number: anchor.number, time: end, x: point.x, y: point.y };
      }, { passive: false, signal: listeners.signal });
      pages.addEventListener('touchcancel', cancelGesture, listenerOptions);
      function localRanges(hashes) {
        // PDF.js can request several intervals concurrently, including a
        // combined span. Allocate only the active one and verify each aligned
        // disk block before exposing even part of it to the document parser.
        var requests = [], active = null, pendingBlock = null, stopped = false;
        function pump() {
          if (stopped || disposed || pendingBlock !== null) return;
          if (!active) {
            if (!requests.length) return;
            active = requests.shift();
            active.data = new Uint8Array(active.end - active.begin);
          }
          pendingBlock = Math.floor(active.position / MAX_CHUNK);
          post({ type: 'joko-pdf-viewer/range', instanceId: instanceId, index: expectedChunk, block: pendingBlock });
        }
        return new class extends window.pdfjsLib.PDFDataRangeTransport {
          constructor() { super(byteSize, null); }
          requestDataRange(begin, end) {
            if (stopped || disposed) return;
            if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || begin >= end || end > byteSize) {
              this.abort(); emit('error', null); return;
            }
            requests.push({ begin: begin, end: end, position: begin });
            pump();
          }
          async accept(command) {
            if (stopped || disposed) return;
            var block = pendingBlock;
            if (!active || block === null || active.checking || command.index !== expectedChunk || command.offset !== block * MAX_CHUNK)
              throw new Error('Unexpected PDF block.');
            active.checking = true;
            var chunk = decodeBase64(command.base64, MAX_CHUNK);
            if (chunk.length !== Math.min(MAX_CHUNK, byteSize - command.offset) || await sha256(chunk) !== hashes[block])
              throw new Error('The PDF block failed verification.');
            if (stopped || disposed) return;
            var end = Math.min(active.end, command.offset + chunk.length);
            active.data.set(chunk.subarray(active.position - command.offset, end - command.offset), active.position - active.begin);
            active.position = end; active.checking = false;
            pendingBlock = null; expectedChunk++;
            if (end === active.end) {
              var complete = active; active = null;
              this.onDataRange(complete.begin, complete.data);
            }
            pump();
          }
          abort() { stopped = true; active = null; pendingBlock = null; requests.length = 0; }
        }();
      }
      async function openDocument(input) {
        loadingTask = window.pdfjsLib.getDocument({ ...input, cMapUrl: 'embedded-cmaps/', cMapPacked: true,
          standardFontDataUrl: 'embedded-fonts/', BinaryDataFactory: EmbeddedBinaryDataFactory,
          useWorkerFetch: false, useSystemFonts: false, useWasm: false, isOffscreenCanvasSupported: false,
          isImageDecoderSupported: false, enableHWA: false, canvasMaxAreaInBytes: 33554432 });
        loadingTask.onPassword = function (update, reason) {
          if (disposed) return;
          passwordReply = update;
          passwordText.value = '';
          document.getElementById('password-hint').textContent = reason === 2 ? labels.incorrectPassword : '';
          passwordForm.hidden = false; emit('password', null); passwordText.focus();
        };
        var opened = await loadingTask.promise;
        if (disposed) return;
        pdfDocument = opened;
        pageCount = pdfDocument.numPages;
        if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > MAX_PAGES) throw new Error('The PDF page count exceeds the mobile preview budget.');
        try {
          var permissions = await pdfDocument.getPermissions();
          textSelectionAllowed = permissions === null || permissions.includes(window.pdfjsLib.PermissionFlag.COPY);
        } catch (_) {}
        if (disposed) return;
        var fragment = document.createDocumentFragment();
        for (var pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
          var section = document.createElement('section'); section.className = 'page'; section.id = 'page-' + String(pageNumber);
          section.dataset.page = String(pageNumber); section.setAttribute('aria-label', text(labels.page, { page: pageNumber, pages: pageCount }));
          var label = document.createElement('span'); label.className = 'page-label'; label.textContent = String(pageNumber) + ' / ' + String(pageCount); section.appendChild(label); fragment.appendChild(section);
        }
        currentPage = Math.min(${initialPosition.page}, pageCount);
        pages.replaceChildren(fragment);
        pageAreaWidth = pages.clientWidth;
        window.addEventListener('resize', refitOnResize, listenerOptions);
        if (currentPage > 1) document.getElementById('page-' + String(currentPage))?.scrollIntoView({ block: 'start' });
        emit('document', null);
        if (typeof IntersectionObserver === 'function') {
          observer = new IntersectionObserver(function (entries) { entries.forEach(function (entry) { if (entry.isIntersecting) void renderPage(Number(entry.target.dataset.page)); }); },
            { root: pages, rootMargin: '100% 0px', threshold: 0.01 });
          document.querySelectorAll('.page').forEach(function (section) { observer.observe(section); });
        }
        renderVisiblePages();
      }
      async function commitBytes() {
        if (!bytes || received !== byteSize) throw new Error('The PDF transfer is incomplete.');
        var data = bytes; var digest = await sha256(data);
        if (disposed) return;
        if (digest !== expectedHash) throw new Error('The PDF transfer SHA-256 identity changed in the renderer bridge.');
        ack('commit', expectedChunk - 1); bytes = null; await openDocument({ data: data });
      }
      async function dispose() {
        if (disposed) return; disposed = true; bytes = null; resourceCache = Object.create(null);
        if (ranges) { ranges.abort(); ranges = null; }
        listeners.abort();
        passwordReply = null; passwordText.value = ''; passwordForm.hidden = true;
        closeFind(); findText.value = ''; findResult.textContent = ''; cancelGesture();
        if (observer) observer.disconnect(); observer = null; renderTasks.forEach(cancelPageRender); renderTasks.clear();
        if (textLayerResizer) textLayerResizer.disconnect();
        document.querySelectorAll('.page-content').forEach(removePageContent);
        rendered.forEach(function (drawing) { drawing.release(); }); rendered.clear(); resident = []; seen.clear();
        try { if (loadingTask) await loadingTask.destroy(); else if (pdfDocument) await pdfDocument.destroy(); } catch (_) {}
        loadingTask = null; pdfDocument = null; pages.replaceChildren();
      }
      function handleCommand(event) {
        var command = parseCommand(event && event.data); if (!command || disposed) return;
        try {
          if (command.command === 'dispose') { void dispose(); return; }
          if (command.command === 'find') {
            if (textSelectionAllowed && pageCount && currentState !== 'error') {
              // Preserve the reader's query on repeated open requests. An
              // old delivery cannot reopen a form the reader already closed.
              if (command.sequence > findSequence) {
                findSequence = command.sequence;
                if (command.open && findForm.hidden) { findForm.hidden = false; findText.focus(); }
                else if (!command.open && !findForm.hidden) closeFind();
              }
              emit(currentState, null);
            }
            return;
          }
          if (command.command === 'fit') { fit = true; zoom = 1; resetRenderedPages(); return; }
          if (command.command === 'zoom-out') { fit = false; zoom = Math.max(MIN_ZOOM, Math.round((zoom - 0.25) * 100) / 100); resetRenderedPages(); return; }
          if (command.command === 'zoom-in') { fit = false; zoom = Math.min(MAX_ZOOM, Math.round((zoom + 0.25) * 100) / 100); resetRenderedPages(); return; }
          if (command.command === 'page-previous' || command.command === 'page-next') {
            if (!pageCount) return;
            linkRequest += 1;
            currentPage = Math.max(1, Math.min(pageCount,
              (currentPage || 1) + (command.command === 'page-next' ? 1 : -1)));
            document.getElementById('page-' + String(currentPage))?.scrollIntoView({ block: 'start' });
            emit(currentState, null); return;
          }
          if (command.command === 'begin') {
            if (bytes || ranges || loadingTask || received !== 0) throw new Error('The PDF transfer has already started.');
            byteSize = command.byteSize; expectedHash = command.sha256Hex;
            expectedChunk = 0; received = 0; emit('receiving', null);
            if (command.rangeHashes) {
              ranges = localRanges(command.rangeHashes);
              ack('begin', -1);
              void openDocument({ range: ranges, length: byteSize, rangeChunkSize: MAX_CHUNK, disableStream: true, disableAutoFetch: true })
                .catch(function (error) { ranges?.abort(); emit('error', error); });
            } else {
              bytes = new Uint8Array(byteSize); ack('begin', -1);
            }
            return;
          }
          if (command.command === 'chunk') {
            if (ranges) {
              void ranges.accept(command).catch(function (error) { ranges?.abort(); emit('error', error); });
              return;
            }
            if (!bytes || command.index !== expectedChunk || command.offset !== received) throw new Error('The PDF transfer chunk is out of order.');
            var chunk = decodeBase64(command.base64, MAX_CHUNK); if (received + chunk.length > byteSize) throw new Error('The PDF transfer exceeds its declared byte size.');
            bytes.set(chunk, received); received += chunk.length; expectedChunk += 1; ack('chunk', command.index); return;
          }
          if (command.command === 'commit') { void commitBytes().catch(function (error) { emit('error', error); }); }
        } catch (error) { emit('error', error); }
      }

      window.addEventListener('message', handleCommand, listenerOptions); document.addEventListener('message', handleCommand, listenerOptions);
      pages.addEventListener('scroll', function () { renderVisiblePages(); updateCurrentPage(); }, { passive: true, signal: listeners.signal });
      function cancelPendingFind() {
        findGeneration++;
        if (findReader) { void findReader.cancel().catch(function () {}); findReader = null; }
      }
      function resetFindResult() {
        cancelPendingFind();
        findResult.textContent = '';
      }
      function closeFind() {
        // Keep the query and completed count only inside this reader.
        cancelPendingFind(); findText.blur(); findForm.hidden = true;
      }
      async function pageMatches(page, query, generation) {
        var reader = page.streamTextContent().getReader();
        var tail = '', separator = '';
        findReader = reader;
        try {
          while (generation === findGeneration) {
            var chunk = await reader.read();
            if (chunk.done || generation !== findGeneration) return false;
            for (var item of chunk.value.items) {
              if (typeof item.str !== 'string') continue;
              var part = tail + separator + item.str.toLocaleLowerCase();
              if (part.includes(query)) return true;
              tail = query.length > 1 ? part.slice(1 - query.length) : '';
              separator = ' ';
            }
          }
          return false;
        } finally {
          if (findReader === reader) { findReader = null; await reader.cancel().catch(function () {}); }
          reader.releaseLock();
        }
      }
      async function findPages(query, generation, navigation) {
        var matches = 0, first = 0;
        for (var number = 1; number <= pageCount; number++) {
          var page = await pdfDocument.getPage(number);
          var release = holdPage(page), found;
          try {
            if (generation !== findGeneration) return;
            found = await pageMatches(page, query, generation);
          } finally { release(); }
          if (generation !== findGeneration) return;
          if (found) { matches++; if (!first) first = number; }
        }
        findResult.textContent = text(labels.matches, { pages: matches });
        if (first && navigation === linkRequest) {
          currentPage = first;
          document.getElementById('page-' + first).scrollIntoView({ block: 'start' }); emit(currentState, null);
        }
      }
      document.getElementById('find-close').addEventListener('click', function () {
        closeFind();
        if (findSequence) emit(currentState, null);
      }, listenerOptions);
      findText.addEventListener('input', resetFindResult, listenerOptions);
      findForm.addEventListener('submit', function (event) {
        event.preventDefault();
        if (disposed || findForm.hidden || !textSelectionAllowed) return;
        resetFindResult();
        var generation = findGeneration, query = findText.value.trim().toLocaleLowerCase();
        findText.blur();
        if (query) void findPages(query, generation, ++linkRequest).catch(function () {
          if (generation === findGeneration) findResult.textContent = labels.error;
        });
      }, listenerOptions);
      passwordForm.addEventListener('submit', function (event) {
        event.preventDefault();
        if (disposed || !passwordReply) return;
        var reply = passwordReply, value = passwordText.value;
        passwordReply = null; passwordText.value = ''; passwordText.blur(); passwordForm.hidden = true; reply(value);
      }, listenerOptions);
      if (!window.pdfjsLib || !window.pdfjsWorker || !window.ReactNativeWebView) { emit('error', 'The offline PDF runtime is unavailable.'); return; }
      emit('ready', null);
    })();
  </script>
</body>
</html>`;
}

function assertRuntimeBundle(runtime: MobilePdfJsRuntimeBundle): void {
  const cMapNames = Object.keys(runtime?.cMaps ?? {}).sort();
  const fontNames = Object.keys(runtime?.standardFonts ?? {}).sort();
  if (!runtime || runtime.version !== mobilePdfViewerLimits.pdfJsVersion || typeof runtime.script !== "string"
    || runtime.script.length < 500_000 || /<\/script/iu.test(runtime.script)
    || !/^[0-9a-f]{64}$/u.test(runtime.scriptSha256Hex)
    || !Number.isSafeInteger(runtime.cMapByteSize) || runtime.cMapByteSize < 1_000_000
    || !/^[0-9a-f]{64}$/u.test(runtime.cMapSha256Hex)
    || !Number.isSafeInteger(runtime.standardFontByteSize) || runtime.standardFontByteSize < 700_000
    || !/^[0-9a-f]{64}$/u.test(runtime.standardFontSha256Hex)
    || cMapNames.length !== mobilePdfViewerLimits.cMapResourceCount
    || !cMapNames.includes("UniGB-UTF16-H.bcmap") || !cMapNames.includes("LICENSE")
    || fontNames.length !== mobilePdfViewerLimits.standardFontResourceCount
    || !fontNames.includes("FoxitSymbol.pfb") || !fontNames.includes("FoxitDingbats.pfb")
    || !fontNames.includes("LICENSE_FOXIT") || !fontNames.includes("LICENSE_LIBERATION")) {
    throw new Error("The audited offline PDF.js runtime bundle is invalid.");
  }
  for (const value of [...Object.values(runtime.cMaps), ...Object.values(runtime.standardFonts)]) {
    if (typeof value !== "string" || value.length < 4 || value.length % 4 !== 0
      || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) throw new Error("The embedded PDF.js resource is invalid.");
  }
}

function pdfViewerState(value: unknown): value is MobilePdfRendererState {
  return value === "ready" || value === "receiving" || value === "password" || value === "document"
    || value === "rendering" || value === "complete" || value === "error";
}

function safeCurrentPage(value: unknown, pageCount: number): value is number {
  return Number.isSafeInteger(value) && (pageCount === 0
    ? value === 0
    : (value as number) >= 1 && (value as number) <= pageCount);
}

function pdfReadingPosition(page: unknown, zoomPercent: unknown, fitToWidth: unknown): MobilePdfReadingPosition | undefined {
  if (!safeCurrentPage(page, mobilePdfViewerLimits.maximumPageCount) || typeof zoomPercent !== "number" ||
    !Number.isSafeInteger(zoomPercent) || zoomPercent < 50 || zoomPercent > 500 ||
    typeof fitToWidth !== "boolean" || (fitToWidth && zoomPercent !== 100)) return undefined;
  return { page, zoomPercent, fitToWidth };
}

function pdfAckCommand(value: unknown): value is MobilePdfViewerAck["command"] {
  return value === "begin" || value === "chunk" || value === "commit";
}

function safeCount(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
}

function viewerError(value: unknown): value is string | null {
  return value === null || typeof value === "string" && value.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function viewerInstanceId(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 128
    || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("The PDF viewer instance identity is invalid.");
  return value;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function boundedText(value: string, maximum: number): string {
  if (typeof value !== "string") return "";
  const exact = value.trim();
  return exact.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(exact) ? exact : "";
}

function cssColor(value: string): string {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/u.test(value) ? value : "#000000";
}

function escapeHtml(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}
