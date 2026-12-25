import { setTimeout as delay } from "node:timers/promises";
import type { BrowserPageText, BrowserPageTextSpec } from "@joko/tool-browser";
import type { UserBrowserCallResult } from "./browser-extension/user-browser-backend.js";

export type BrowserReadPage = Record<string, unknown> & { readonly ok: boolean };

export function browserReadFailure(error: unknown): BrowserReadPage {
  const result = error as Partial<UserBrowserCallResult> | undefined;
  const details = result?.data;
  const reason = details?.["reason"];
  return { ok: false,
    message: typeof result?.message === "string" && result.message ? result.message : "The page could not be read.",
    errorCode: typeof result?.errorCode === "string" ? result.errorCode : "BROWSER_RUNTIME_ACTION_FAILED",
    ...(typeof details?.["error"] === "string" ? { error: details["error"] } : {}),
    ...(reason !== undefined && reason !== null ? { reason: typeof reason === "string" ? reason.slice(0, 500) : reason } : {}) };
}

export function extensionPageText(outcome: UserBrowserCallResult, maxChars: number): BrowserPageText {
  if (!outcome.ok) throw outcome;
  const value = outcome.data?.["result"] as Partial<BrowserPageText> | undefined;
  if (!value || typeof value.text !== "string" || value.text.length > maxChars ||
    typeof value.length !== "number" || !Number.isSafeInteger(value.length) || value.length < value.text.length ||
    typeof value.found !== "boolean" || typeof value.url !== "string") {
    throw new Error("The browser extension returned an invalid page read.");
  }
  return { ok: value.ok !== false, text: value.text, length: value.length, found: value.found, url: value.url,
    title: typeof value.title === "string" ? value.title : "", readyState: typeof value.readyState === "string" ? value.readyState : "complete",
    ...(typeof value.error === "string" ? { error: value.error } : {}), ...(value.capped === true ? { capped: true } : {}) };
}

const LOADING = /loading|please wait|just a moment|redirecting|加载|載入|请稍|請稍|正在|読み込み|(?:…|\.\.\.)\s*$/iu;
const PLACEHOLDER = /^(?:about|chrome|chrome-search|edge|brave|devtools):/iu;

export async function readBrowserTab(options: {
  readonly spec: BrowserPageTextSpec & { offset: number; maxChars: number };
  readonly opened: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  read(spec: BrowserPageTextSpec, timeoutMs?: number): Promise<BrowserPageText>;
  login?(url: string): Promise<unknown>;
}): Promise<BrowserReadPage> {
  const { spec, read, opened, signal } = options;
  const { offset, maxChars, selector } = spec;
  const start = Date.now(), limit = Math.min(5000, options.timeoutMs ?? 5000);
  // Reuse a settled read. Probe the document independently when the requested
  // slice would hide a loading placeholder or a redirect.
  const probe = opened && (selector !== undefined || offset > 0 || maxChars < 200);
  const firstSpec = probe ? { maxChars: 200 } : spec;
  let previous = -1, stable = 0;
  try {
    let page = await read(firstSpec, options.timeoutMs);
    while (page.ok) {
      signal?.throwIfAborted();
      const elapsed = Date.now() - start;
      const loading = page.length < 200 && LOADING.test(page.text) && elapsed < 3000;
      stable = page.length === previous ? stable + 1 : 1;
      previous = page.length;
      const settled = !PLACEHOLDER.test(page.url) && page.readyState !== "loading" && !loading;
      if (elapsed >= limit || (settled && (!opened || page.length >= 1500
        || (page.length > 0 ? stable >= (page.readyState !== "complete" && page.length < 200 ? 4 : 2)
          : page.readyState === "complete" && elapsed >= 2000)))) break;
      await delay(Math.min(250, limit - elapsed), undefined, { signal });
      page = await read(firstSpec, Math.max(100, limit - (Date.now() - start)));
    }
    if (probe && page.ok) page = await read(spec, options.timeoutMs);
    const unmatched = page.ok && !page.found && selector !== undefined;
    if (unmatched) page = await read({ offset, maxChars }, options.timeoutMs);
    if (!page.ok) return { ...browserReadFailure(new Error(page.error || "The page could not be read.")), url: page.url };
    const loginWall = await options.login?.(page.url);
    const hints: string[] = [];
    if (unmatched) hints.push('Selector "' + selector + '" matched no element; returned whole-page text.');
    if (page.capped) hints.push("The extension supplied only the start of the page. Use a selector to read a specific section. The character count covers only the returned portion.");
    else if (!unmatched && !page.length) hints.push("No visible text on this page. Use screenshot or snapshot.");
    const end = offset + page.text.length;
    return { ok: true, url: page.url, ...(page.title ? { title: page.title } : {}), ...(loginWall ? { loginWall } : {}),
      text: page.text, chars: page.length,
      ...(end < page.length ? { truncated: true, nextOffset: end } : page.capped ? { truncated: true } : {}),
      ...(hints.length ? { hint: hints.join(" ") } : {}) };
  } catch (error) {
    signal?.throwIfAborted();
    return browserReadFailure(error);
  }
}
