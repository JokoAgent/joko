export const BROWSER_EXTENSION_READ_ACTIONS = [
  "tabs",
  "navigate",
  "open",
  "snapshot",
  "extract",
  "text",
  "content",
  "screenshot",
  "console",
  "requests",
  "responseBody",
  "wait",
  "pdf",
  "debuggerAccess",
  "unmark"
] as const;

export const BROWSER_EXTENSION_INTERACT_ACTIONS = [
  "click",
  "type",
  "press",
  "select",
  "hover",
  "scroll",
  "focus",
  "close",
  "upload",
  "evaluate",
  "clickCoords",
  "drag",
  "dialog",
  "resize",
  "cdp"
] as const;

const UNADDRESSED_ACTIONS: readonly unknown[] = ["tabs", "debuggerAccess", "unmark"];
const EXTRACT_ATTRIBUTE_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]{0,99}$/u;

export type BrowserExtensionReadAction = (typeof BROWSER_EXTENSION_READ_ACTIONS)[number];
export type BrowserExtensionInteractAction = (typeof BROWSER_EXTENSION_INTERACT_ACTIONS)[number];
export type BrowserExtensionAction = BrowserExtensionReadAction | BrowserExtensionInteractAction;

export interface BrowserExtensionPolicy {
  readonly read: { readonly block: string[] };
  readonly interact: { readonly allow: string[]; readonly block: string[] };
}

export interface BrowserExtensionPolicyDenial {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
  readonly host?: string;
  readonly execution: "not_executed";
}

export type BrowserExtensionPolicyVerdict =
  | { readonly ok: true; readonly host?: string }
  | BrowserExtensionPolicyDenial;

export function isBrowserExtensionReadAction(
  action: unknown
): action is BrowserExtensionReadAction {
  return (BROWSER_EXTENSION_READ_ACTIONS as readonly unknown[]).includes(action);
}

export function isBrowserExtensionInteractAction(
  action: unknown
): action is BrowserExtensionInteractAction {
  return (BROWSER_EXTENSION_INTERACT_ACTIONS as readonly unknown[]).includes(action);
}

export function defaultBrowserExtensionPolicy(): BrowserExtensionPolicy {
  return { read: { block: [] }, interact: { allow: ["*"], block: [] } };
}

export function normalizeBrowserExtensionHost(value: unknown): string {
  if (typeof value !== "string") throw new Error("Enter a domain, for example example.test.");
  const text = value.trim().toLowerCase();
  const exact = text.startsWith("=");
  const raw = exact ? text.slice(1) : text.replace(/^\*\./u, "");
  if (/^\[[0-9a-f:.]+\]$/u.test(raw)) {
    const host = new URL(`https://${raw}`).hostname;
    return `${exact ? "=" : ""}${host}`;
  }
  if (!raw || /[\s/@:?#\\]/u.test(raw)) {
    throw new Error("Enter a domain only, without a URL, port, or path.");
  }
  const host = new URL(`https://${raw}`).hostname;
  if (host !== raw && !/[^\u0000-\u007f]/u.test(raw)) throw new Error("Invalid domain.");
  if (
    host.length > 253
    || host.endsWith(".")
    || host.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))
  ) {
    throw new Error("Invalid domain.");
  }
  return `${exact ? "=" : ""}${host}`;
}

export function checkBrowserExtensionTarget(
  action: unknown,
  url: unknown
): BrowserExtensionPolicyVerdict {
  const deny = (error: string, message: string): BrowserExtensionPolicyDenial => ({
    ok: false,
    error,
    message,
    execution: "not_executed"
  });
  if (!isBrowserExtensionReadAction(action) && !isBrowserExtensionInteractAction(action)) {
    return deny("INVALID_ACTION", "Choose a supported browser action.");
  }
  if (UNADDRESSED_ACTIONS.includes(action)) return { ok: true };
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    return deny("INVALID_URL", "Provide a full HTTP or HTTPS URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    return deny("URL_NOT_ALLOWED", "Only HTTP/HTTPS URLs without embedded credentials are supported.");
  }
  return { ok: true, host: parsed.hostname.toLowerCase().replace(/\.$/u, "") };
}

export interface BrowserExtensionJobPayload {
  url?: string;
  browser?: string;
  limit?: number;
  maxChars?: number;
  waitMs?: number;
  host?: string;
  selector?: string;
  from?: string;
  ref?: string;
  text?: string;
  key?: string;
  waitFor?: string;
  emptySelector?: string;
  after?: string;
  values?: string[];
  fields?: Record<string, string | { selector: string; attr?: string }>;
  multiple?: boolean;
  submit?: boolean;
  tabId?: number;
  [key: string]: unknown;
}

const TAB_ADDRESSED_ACTIONS = [
  "focus", "close", "screenshot", "console", "requests", "responseBody",
  "evaluate", "clickCoords", "drag", "dialog", "resize", "wait", "pdf", "cdp", "unmark"
];

function validateParityPayload(action: string, payload: BrowserExtensionJobPayload): void {
  const finite = (value: unknown, lo: number, hi: number): boolean =>
    typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi;
  const boundedString = (value: unknown, max: number): boolean =>
    typeof value === "string" && value.length <= max;

  if (payload.tabId != null && (!Number.isInteger(payload.tabId) || payload.tabId < 0)) {
    throw new Error("Invalid tab id.");
  }
  if (TAB_ADDRESSED_ACTIONS.includes(action) && payload.tabId == null) {
    throw new Error("This action needs the tab id from tabs or open.");
  }
  if (
    action === "clickCoords"
    && !payload.ref
    && !payload.selector
    && (!finite(payload.x, 0, 100_000) || !finite(payload.y, 0, 100_000))
  ) {
    throw new Error("clickCoords needs x and y in CSS pixels, or a ref or selector.");
  }
  if (
    payload.modifiers != null
    && (
      !Array.isArray(payload.modifiers)
      || payload.modifiers.length > 4
      || payload.modifiers.some((modifier) => !["Alt", "Control", "ControlOrMeta", "Meta", "Shift"].includes(modifier as string))
    )
  ) {
    throw new Error("modifiers must be Alt, Control, ControlOrMeta, Meta, or Shift.");
  }
  if (action === "drag") {
    const end = (ref: unknown, selector: unknown, x: unknown, y: unknown): boolean =>
      Boolean(ref) || Boolean(selector) || (finite(x, 0, 100_000) && finite(y, 0, 100_000));
    if (!end(payload.startRef, payload.startSelector, payload.startX, payload.startY)) {
      throw new Error("drag needs a start ref, selector, or coordinates.");
    }
    if (!end(payload.endRef, payload.endSelector, payload.endX, payload.endY)) {
      throw new Error("drag needs an end ref, selector, or coordinates.");
    }
  }
  if (action === "resize" && (!finite(payload.width, 200, 10_000) || !finite(payload.height, 200, 10_000))) {
    throw new Error("resize needs width and height of 200-10000.");
  }
  if (action === "evaluate" && (typeof payload.fn !== "string" || !payload.fn.trim() || payload.fn.length > 200_000)) {
    throw new Error("evaluate needs fn source of at most 200000 characters.");
  }
  if (action === "responseBody" && !boundedString(payload.requestUrl, 8_192)) {
    throw new Error("responseBody needs the request URL.");
  }
  if (action === "dialog" && payload.promptText != null && !boundedString(payload.promptText, 16_000)) {
    throw new Error("Invalid promptText.");
  }
  if (action === "upload" && payload.op != null) {
    if (!["begin", "chunk", "finish", "abort"].includes(payload.op as string)) {
      throw new Error("upload op must be begin, chunk, finish, or abort.");
    }
    if (!boundedString(payload.transfer, 64) || !payload.transfer) {
      throw new Error("Invalid upload transfer.");
    }
    const chunkFiles = payload.chunkFiles as Array<{ name?: unknown; mimeType?: unknown }> | undefined;
    if (
      payload.op === "begin"
      && (
        !Array.isArray(chunkFiles)
        || chunkFiles.length === 0
        || chunkFiles.length > 20
        || chunkFiles.some((file) => !file || !boundedString(file.name, 255) || !file.name
          || (file.mimeType != null && !boundedString(file.mimeType, 200)))
      )
    ) {
      throw new Error("upload begin needs 1-20 files with a name.");
    }
    if (
      payload.op === "chunk"
      && (
        !Number.isInteger(payload.file)
        || (payload.file as number) < 0
        || (payload.file as number) > 19
        || !boundedString(payload.data, 6_000_000)
      )
    ) {
      throw new Error("upload chunk needs a file index and at most about 4 MB of base64 data.");
    }
  } else if (action === "upload") {
    const files = payload.files as Array<{ name?: unknown; data?: unknown; mimeType?: unknown }> | undefined;
    const paths = payload.paths as unknown[] | undefined;
    if (files == null && paths == null) throw new Error("upload needs files or paths.");
    if (
      files != null
      && (
        !Array.isArray(files)
        || files.length === 0
        || files.length > 20
        || files.some((file) => !file || !boundedString(file.name, 255) || !file.name
          || typeof file.data !== "string" || (file.mimeType != null && !boundedString(file.mimeType, 200)))
      )
    ) {
      throw new Error("upload needs 1-20 files with name and base64 data.");
    }
    if (files != null && files.reduce((total, file) => total + (file.data as string).length, 0) > 40_000_000) {
      throw new Error("Upload files must total at most about 30 MB.");
    }
    if (
      paths != null
      && (
        !Array.isArray(paths)
        || paths.length === 0
        || paths.length > 20
        || paths.some((item) => !boundedString(item, 4_096) || !item
          || !(/^\//u.test(item as string) || /^[A-Za-z]:[\\/]/u.test(item as string) || /^\\\\[^\\/]/u.test(item as string)))
        || (files != null && files.length !== paths.length)
      )
    ) {
      throw new Error("upload paths must be 1-20 absolute file paths, one per file.");
    }
  }
  if (action === "cdp") {
    if (!["begin", "end", "events", "command"].includes(payload.op as string)) {
      throw new Error("cdp op must be begin, end, events, or command.");
    }
    if (payload.op === "command" && (typeof payload.method !== "string" || !/^[A-Za-z]+\.[A-Za-z]+$/u.test(payload.method))) {
      throw new Error("cdp command needs a protocol method such as Network.getCookies.");
    }
    if (
      payload.params != null
      && (typeof payload.params !== "object" || Array.isArray(payload.params) || JSON.stringify(payload.params).length > 1_000_000)
    ) {
      throw new Error("cdp params must be an object of at most 1 MB.");
    }
  }
  for (const key of ["timeMs", "timeoutMs"] as const) {
    if (payload[key] != null && !finite(payload[key], 0, 120_000)) {
      throw new Error(`${key} must be 0-120000.`);
    }
  }
  if (payload.loadState != null && !["load", "domcontentloaded", "networkidle"].includes(payload.loadState as string)) {
    throw new Error("loadState must be load, domcontentloaded, or networkidle.");
  }
  for (const key of ["textGone", "urlIncludes", "filter", "startRef", "endRef", "startSelector", "endSelector", "button"] as const) {
    if (payload[key] != null && !boundedString(payload[key], 8_192)) {
      throw new Error(`Invalid ${key}.`);
    }
  }
}

export function validateBrowserExtensionJob(
  action: unknown,
  input: unknown = {}
): BrowserExtensionJobPayload {
  if (!isBrowserExtensionReadAction(action) && !isBrowserExtensionInteractAction(action)) {
    throw new Error("Unsupported browser action.");
  }
  const payload = (
    input && typeof input === "object" && !Array.isArray(input) ? input : {}
  ) as BrowserExtensionJobPayload;
  if (!UNADDRESSED_ACTIONS.includes(action) && (typeof payload.url !== "string" || payload.url.length > 8_192)) {
    throw new Error("Provide a full URL of at most 8192 characters.");
  }
  if (payload.browser != null && (typeof payload.browser !== "string" || payload.browser.length > 128)) {
    throw new Error("Invalid browser connection id.");
  }
  if (
    payload.limit != null
    && (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > (action === "snapshot" ? 500 : 100))
  ) {
    throw new Error(`Limit must be 1-${action === "snapshot" ? 500 : 100}.`);
  }
  if (payload.maxChars != null && (!Number.isInteger(payload.maxChars) || payload.maxChars < 256 || payload.maxChars > 30_000)) {
    throw new Error("maxChars must be 256-30000.");
  }
  if (payload.waitMs != null && (!Number.isInteger(payload.waitMs) || payload.waitMs < 0 || payload.waitMs > 15_000)) {
    throw new Error("waitMs must be 0-15000.");
  }
  if (payload.host != null) normalizeBrowserExtensionHost(payload.host);
  for (const key of ["selector", "from", "ref", "text", "key", "waitFor", "emptySelector", "after"] as const) {
    const value = payload[key];
    if (value != null && (typeof value !== "string" || value.length > (key === "text" ? 16_000 : 2_000))) {
      throw new Error(`Invalid ${key}.`);
    }
  }
  validateParityPayload(action as string, payload);
  if (["click", "type", "select", "hover", "upload"].includes(action as string) && !payload.ref && !payload.selector) {
    throw new Error("Provide a fresh snapshot ref or CSS selector.");
  }
  if (action === "type" && typeof payload.text !== "string") {
    throw new Error("Typing requires text (an empty string clears the field).");
  }
  if (action === "press" && !payload.key) throw new Error("Provide the key to press.");
  if (
    action === "select"
    && (
      !Array.isArray(payload.values)
      || payload.values.length > 100
      || payload.values.some((value) => typeof value !== "string" || value.length > 2_000)
    )
  ) {
    throw new Error("Provide an array of option values.");
  }
  if (action === "extract") {
    const fields = payload.fields;
    if (
      !fields
      || typeof fields !== "object"
      || Array.isArray(fields)
      || Object.keys(fields).length === 0
      || Object.keys(fields).length > 30
    ) {
      throw new Error("Extract requires 1-30 fields.");
    }
    if (Object.keys(fields).some((key) => !key || key.length > 32 || /[\u0000-\u001f]/u.test(key))) {
      throw new Error("Field names must contain 1-32 printable characters.");
    }
    for (const spec of Object.values(fields)) {
      const invalid = typeof spec === "string"
        ? !spec || spec.length > 2_000
        : !spec
          || typeof spec.selector !== "string"
          || !spec.selector
          || spec.selector.length > 2_000
          || (spec.attr != null && (typeof spec.attr !== "string" || !EXTRACT_ATTRIBUTE_NAME.test(spec.attr)));
      if (invalid) {
        throw new Error("Each field needs a CSS selector; attr must be an attribute name.");
      }
    }
    if (payload.after != null && !payload.multiple) {
      throw new Error("after requires multiple records.");
    }
  }
  return payload;
}

const CREDENTIAL_WORDS = new Set([
  "code", "token", "secret", "key", "apikey", "password", "passwd", "pwd", "pass",
  "session", "sessionid", "sid", "state", "nonce", "auth", "authorization", "signature",
  "sig", "otp", "pin", "ticket", "assertion", "saml", "sso", "reset", "invite",
  "verifier", "challenge", "access", "refresh", "bearer", "unlock", "recover",
  "recovery", "magic", "invitation", "activation", "verification", "credential", "credentials"
]);
const CONTEXT_WORDS = new Set([
  "reset", "verify", "verification", "confirm", "confirmation", "activate", "activation",
  "invite", "magic", "auth", "authenticate", "authorize", "unlock", "recover", "recovery",
  "password", "passcode", "signin", "signup", "login", "callback", "redirect", "token"
]);
const MAX_DECODE_PASSES = 4;
const CREDENTIAL_MIN_LENGTH = 16;

function normalizeEncoding(text: string): string {
  let current = text;
  for (let index = 0; index < MAX_DECODE_PASSES; index += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

const words = (text: string): string[] =>
  text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);

const credentialKey = (key: string): boolean => {
  const decoded = normalizeEncoding(key);
  const parts = words(decoded.replace(/([a-z])([0-9])/gu, "$1 $2"));
  return parts.length > 0 && parts.some((word) => CREDENTIAL_WORDS.has(word));
};

const opaque = (value: string): boolean =>
  value.length >= 32 && /^[A-Za-z0-9._~+/=-]+$/u.test(value);

function redactSegments(pathname: string): string {
  const segments = pathname.split("/");
  let context = false;
  let changed = false;
  for (let index = 0; index < segments.length; index += 1) {
    const decoded = normalizeEncoding(segments[index]!);
    const parts = words(decoded);
    if (parts.some((word) => CONTEXT_WORDS.has(word))) {
      context = true;
      const remainder = parts.filter((word) => !CONTEXT_WORDS.has(word)).join("");
      if (remainder.length >= CREDENTIAL_MIN_LENGTH) {
        segments[index] = "REDACTED";
        changed = true;
      }
      continue;
    }
    if (context && decoded.length >= CREDENTIAL_MIN_LENGTH) {
      segments[index] = "REDACTED";
      changed = true;
    }
  }
  return changed ? segments.join("/") : pathname;
}

function sanitizeNested(decoded: string): string {
  if (/^https?:\/\//iu.test(decoded)) return redactBrowserUrl(decoded);
  if (decoded.startsWith("/")) return redactSegments(decoded);
  return decoded;
}

export function redactBrowserUrl<T>(raw: T): T;
export function redactBrowserUrl(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  let changed = false;
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    changed = true;
  }
  for (const [key, value] of [...parsed.searchParams]) {
    const decoded = normalizeEncoding(value);
    if (credentialKey(key) || opaque(decoded)) {
      parsed.searchParams.set(key, "REDACTED");
      changed = true;
      continue;
    }
    const nested = sanitizeNested(decoded);
    if (nested !== decoded) {
      parsed.searchParams.set(key, nested);
      changed = true;
    }
  }
  const fragment = parsed.hash ? parsed.hash.slice(1) : "";
  if (fragment && normalizeEncoding(fragment).includes("=")) {
    parsed.hash = "#REDACTED";
    changed = true;
  } else if (fragment) {
    const redacted = redactSegments(fragment);
    if (redacted !== fragment) {
      parsed.hash = `#${redacted}`;
      changed = true;
    }
  }
  const redactedPath = redactSegments(parsed.pathname);
  if (redactedPath !== parsed.pathname) {
    parsed.pathname = redactedPath;
    changed = true;
  }
  return changed ? parsed.href : raw;
}
