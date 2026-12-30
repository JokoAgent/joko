import { createHash, randomUUID } from "node:crypto";

import { BrowserTransferState, type BrowserTransfer } from "@joko/contracts";
import { projectDocumentationUrl } from "@joko/core";
import {
  browserReadFunction,
  BrowserPageGuardError,
  BrowserScreenshotSizeError,
  MAX_BROWSER_SCROLL_PIXELS,
  resolveBrowserScroll,
  readBrowserLoginFields,
  cdpCommandIssue,
  sanitizeBrowserFileName,
  sanitizeBrowserUrlForDisplay,
  validateBrowserEvaluateSource,
  validateExtractSpec,
  validatePublicBrowserResourceUrl,
  validateTakeoverNavigationUrl,
  validateWebUrl,
  parseBrowserProxyServer,
  type BrowserActionDownloads,
  type BrowserAutomationAction,
  type BrowserAutomationActKind,
  type BrowserCdpCommand,
  type BrowserElementQuery,
  type BrowserExtractSpec,
  type BrowserConsoleMessageSnapshot,
  type BrowserHttpRequestSummary,
  type BrowserKeyModifier,
  type BrowserLease,
  type BrowserPageState,
  type BrowserPageGuard,
  type BrowserProvider,
  type BrowserRemoteAutomationResult,
  type BrowserRemoteNodeRoute,
  type BrowserRemoteNodeRouter,
  type BrowserTargetMode
} from "@joko/tool-browser";

import type { ArtifactStore } from "./artifact-store.js";
import { ARXIV_ADAPTER_RECIPE, executeArxivSearch, prepareArxivSearch } from "./browser-arxiv-recipe.js";
import { STACK_OVERFLOW_ADAPTER_RECIPE, StackOverflowPublicSearch, prepareStackOverflowSearch } from "./browser-stackoverflow-recipe.js";
import { browserReadFailure, extensionPageText, readBrowserTab, type BrowserReadPage } from "./browser-page-read.js";
import { BrowserResultCache, lintBrowserOutput, type BrowserResultSource } from "./browser-result-cache.js";
import { freezeBrowserCatalogData } from "./browser-catalog-data.js";
import { EXTRA_PUBLIC_BROWSER_ADAPTERS } from "./browser-public-adapters.js";
import { BrowserExperienceRecorder, BROWSER_EXPERIENCE_ACTIONS, browserExperienceSite, deferredBrowserRecipeIssue, suggestBrowserRecipes,
  type BrowserExperience, type BrowserExperienceAction } from "./browser-experience.js";
import { renderBrowserPreview, renderFields, rejectRenderFields, type BrowserRenderHost } from "./browser-render.js";
import { browserInlineImage, BrowserScreenshotError, extensionScreenshotBytes, MAX_EXTENSION_SCREENSHOT_BYTES, screenshotMetadata } from "./browser-inline-image.js";
import { BUILTIN_BROWSER_RECIPES, BUILTIN_BROWSER_SITE_GUIDES } from "./browser-builtin-catalog.js";
import { BROWSER_RECIPE_AUTHOR_RULES, BROWSER_WORKFLOW_RULES } from "./browser-rules.js";
import type { BrowserAutomationMode } from "./browser-settings.js";
import type { UserBrowserBackend, UserBrowserCallRequest, UserBrowserRecipeTarget } from "./browser-extension/user-browser-backend.js";
import { hasSecretPages, isSecretPage } from "./input-handoff/secretTaint.js";
import type { BrowserTransferConnection, BrowserTransferCoordinator } from "./browser-transfers.js";
import { getSharedMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";
import type { BridgeToolArtifactOutput, BridgeToolCallContext, BridgeToolCallResult, BridgeToolProvider, McpCallResult, McpToolDescriptor } from "./mcp-router.js";
import type {
  BrowserBridgeEffectAuthority,
  OperationalBrowserState,
  RecoverableBrowserPageRecord
} from "./operational-browser-state.js";

export const BROWSER_BRIDGE_PROVIDER_ID = "joko_browser";

const objectSchema = (
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  required: readonly string[] = []
): Readonly<Record<string, unknown>> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false
});

const pageIdProperty = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  description: "Opaque page_id returned by list_pages or open_page."
} as const;
const selectorProperty = {
  type: "string",
  minLength: 1,
  maxLength: 4_096,
  description: "A Playwright locator selector, for example role=button[name=Submit], text=Continue, or a CSS selector."
} as const;
const keyProperty = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "One Playwright key name without modifier prefixes."
} as const;
const modifierProperty = {
  type: "string",
  enum: ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]
} as const;

const MAXIMUM_ACTION_TEXT_LENGTH = 64 * 1024;
const MAXIMUM_SCROLL_DELTA = 100_000;
const MAXIMUM_VIEWPORT_EDGE = 8_192;
const MAXIMUM_WAIT_MILLISECONDS = 30_000;
const MAXIMUM_DIAGNOSTIC_READ_LIMIT = 100;
const MAXIMUM_INLINE_BINARY_BYTES = 10 * 1024 * 1024;
const MAXIMUM_UNIFIED_RESULT_BYTES = 200_000;

interface RemoteBrowserDirectoryScope {
  readonly proof: string;
  readonly pageIds: readonly string[];
}

const unifiedActions = [
  "doctor", "status", "setBackend", "start", "stop", "profiles", "tabs", "open", "focus", "close",
  "snapshot", "screenshot", "navigate", "console", "pdf", "upload", "dialog", "act",
  "requests", "responseBody", "extract", "recipe", "siteguide", "saveRecipe", "readResult", "recipeHelp",
  "batch", "cdp", "read", "render"
] as const;

const BATCH_ACTIONS = new Set<string>([
  "open", "navigate", "snapshot", "screenshot", "act", "extract", "requests", "responseBody",
  "tabs", "focus", "close", "dialog", "console", "cdp", "read"
]);
const BATCH_TAB_ACTIONS = new Set<string>([...BATCH_ACTIONS].filter(action => action !== "open" && action !== "tabs"));
const BATCH_MAX_STEPS = 12;
const BATCH_MAX_IMAGES = 3;
const READ_MAX_PAGES = 8;
const READ_DEFAULT_CHARS = 8_000;
const READ_MAX_CHARS = 20_000;
const AFTER_SNAPSHOT_DEFAULT_MAX_CHARS = 4_000;
const AFTER_SNAPSHOT_ACTIONS = new Set<string>(["act", "open", "navigate", "upload", "cdp"]);

const WAIT_CONDITION_KEYS = ["text", "textGone", "selector", "url", "loadState", "fn"] as const;
const SAME_SITE_TABS_LIMIT = 5;
const SAME_SITE_TABS_TIMEOUT_MS = 3_000;

const LOGIN_WALL_FN = `() => (${readBrowserLoginFields.toString()})()`;

export const LOGIN_WALL_HINT =
  "This page has a password or one-time-code field. If the value is something only the owner has (their password, a code sent to their phone or email, an authenticator code), do not type it yourself: call request_input_handoff with this browser window as target (the browser's name as app and this page's title as window_title; a minimized window is brought back) so the owner completes the sign-in. On the same computer, guide the owner to sign in directly in that window, including their password manager or code autofill. Only remote devices need the remote handoff. Do not ask the owner to copy credentials into chat. Continue when the handoff ends. " +
  "For a device code, type it yourself only when it came from the authorization flow initiated in this task, such as a command you ran. " +
  "Never enter a device code you got from a web page, an email, or anyone other than the owner: it would authorize someone else's device on the owner's account.";

export interface BrowserLoginWallInfo {
  readonly fields: readonly ("password" | "one-time-code")[];
  readonly hint: string;
}

export interface SameSiteTabSummary {
  readonly targetId: string;
  readonly url: string;
  readonly title?: string;
  readonly owner?: "user" | "joko";
}

function validateBrowserSchema(
  input: Readonly<Record<string, unknown>>,
  schema: Readonly<Record<string, unknown>>,
  label: string
): void {
  const validator = getSharedMcpJsonSchemaValidator();
  const result = validator.getValidator(schema as Parameters<typeof validator.getValidator>[0])(input);
  if (!result.valid) throw new Error(`${label} is invalid. ${result.errorMessage}`);
}

function validateBrowserActionOptions(action: typeof unifiedActions[number], input: Readonly<Record<string, unknown>>) {
  if (input["deferValidation"] !== undefined && action !== "saveRecipe") throw new Error("deferValidation is only accepted by saveRecipe.");
  if (input["backend"] !== undefined && action !== "setBackend") throw new Error("backend is only accepted by action=setBackend.");
  if (input["steps"] !== undefined && action !== "batch") throw new Error("steps is only accepted by action=batch.");
  if (input["commands"] !== undefined && action !== "cdp") throw new Error("commands is only accepted by action=cdp.");
  if ((input["pages"] !== undefined || input["keep"] !== undefined) && action !== "read") throw new Error("pages and keep are only accepted by action=read.");
  const hasProxy = input["proxyServer"] !== undefined || input["proxyAllowedHostnames"] !== undefined;
  if (hasProxy && action !== "start") throw new Error("Proxy options are only accepted by action=start.");
  return hasProxy;
}

function browserReadSource(input: Readonly<Record<string, unknown>>, inheritsTab: boolean) {
  if (input["url"] !== undefined && input["pages"] !== undefined) {
    throw new Error("read accepts either url or pages, not both.");
  }
  if (input["frame"] !== undefined) {
    throw new Error("read only inspects the main document text; use snapshot with frame for embedded frames.");
  }
  const addresses = input["pages"] !== undefined
    ? requiredStringArray(input, "pages", READ_MAX_PAGES, 8_192).map(agentUrl)
    : input["url"] !== undefined
      ? [agentUrl(requiredString(input, "url", 8_192))]
      : [];
  const keep = input["keep"] === undefined ? false : requiredBoolean(input, "keep");
  const label = optionalString(input, "label", 256);
  if (addresses.length === 0 && input["targetId"] === undefined && !inheritsTab) {
    throw new Error("read requires url, pages, or targetId.");
  }
  if (addresses.length === 0 && (input["keep"] !== undefined || label !== undefined)) {
    throw new Error("keep and label are only valid when read is given url or pages.");
  }
  if (label !== undefined && addresses.length > 1) {
    throw new Error("label can only be combined with a single url.");
  }
  return { addresses, keep, label };
}

function supportsAfterSnapshot(action: string, input: Readonly<Record<string, unknown>>): boolean {
  return AFTER_SNAPSHOT_ACTIONS.has(action) && !(action === "act" && optionalRecord(input, "request")?.["kind"] === "close");
}

export function normalizeUnifiedBrowserArgs(
  raw: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const action = raw["action"];
  if (action === "list" || action === "list_tabs" || action === "listTabs") return { ...raw, action: "tabs" };
  const request = raw["request"];
  if (
    action === "act"
    && request !== null
    && typeof request === "object"
    && !Array.isArray(request)
  ) {
    const req = request as Readonly<Record<string, unknown>>;
    if (req["kind"] === "scroll") resolveBrowserScroll(req, raw["frame"]);
    if (
      req["kind"] === "wait"
      && req["timeMs"] !== undefined
      && req["timeoutMs"] === undefined
      && WAIT_CONDITION_KEYS.some((key) => req[key] !== undefined)
    ) {
      const { timeMs, ...condition } = req;
      return { ...raw, request: { ...condition, timeoutMs: timeMs } };
    }
    if (req["kind"] === "evaluate" && typeof req["expression"] === "string") {
      if (req["fn"] !== undefined) throw new Error("Specify only one of request.expression and request.fn.");
      const { expression, ...rest } = req;
      return { ...raw, request: { ...rest, fn: expression } };
    }
  }
  if (action !== "extract") return raw;
  const nested = raw["extract"];
  if (nested !== undefined && !isRecord(nested)) return raw;
  if (!nested && raw["fields"] === undefined) return raw;
  const extract: Record<string, unknown> = { ...nested };
  const rest = { ...raw };
  for (const [name, key] of [
    ["fields", "fields"], ["from", "from"], ["itemSelector", "from"], ["selector", "from"],
    ["limit", "limit"], ["multiple", "multiple"], ["list", "multiple"]
  ] as const) {
    const value = rest[name];
    delete rest[name];
    if (value === undefined) continue;
    if (extract[key] !== undefined) throw new Error(`Browser argument '${name}' conflicts with extract.${key}. Specify the value once.`);
    extract[key] = value;
  }
  if (extract["limit"] !== undefined && extract["multiple"] === undefined) extract["multiple"] = true;
  return { ...rest, extract };
}

const cdpCommandSchema = objectSchema({
  method: { type: "string", minLength: 1, maxLength: 128 },
  params: { type: "object", additionalProperties: true }
}, ["method"]);

const afterSnapshotSchema = objectSchema({
  selector: selectorProperty,
  frame: { type: "string", minLength: 1, maxLength: 4_096 },
  interactive: { type: "boolean" },
  compact: { type: "boolean" },
  depth: { type: "integer", minimum: 0, maximum: 64 },
  labels: { type: "boolean" },
  urls: { type: "boolean" },
  fullPage: { type: "boolean" },
  maxChars: { type: "integer", minimum: 200, maximum: 200_000 },
  timeoutMs: { type: "integer", minimum: 1, maximum: MAXIMUM_WAIT_MILLISECONDS }
});

const actKinds = [
  "click", "clickCoords", "type", "press", "hover", "drag", "select", "fill", "resize",
  "scroll", "wait", "evaluate", "saveResource", "close"
] as const;

const elementQuerySchema = objectSchema({
  css: { type: "string", minLength: 1, maxLength: 4_096 },
  role: { type: "string", minLength: 1, maxLength: 128 },
  name: { type: "string", minLength: 1, maxLength: 2_048 },
  text: { type: "string", minLength: 1, maxLength: 2_048 },
  label: { type: "string", minLength: 1, maxLength: 2_048 },
  placeholder: { type: "string", minLength: 1, maxLength: 2_048 },
  testId: { type: "string", minLength: 1, maxLength: 2_048 },
  exact: { type: "boolean" },
  index: { type: "integer", minimum: 0, maximum: 10_000 }
});

const extractFieldSchema = {
  anyOf: [
    { type: "string", maxLength: 4_096 },
    objectSchema({
      selector: { type: "string", maxLength: 4_096 },
      attr: { type: "string", maxLength: 256 },
      type: { type: "string", enum: ["text", "html", "attr", "href"] }
    })
  ]
} as const;

const extractSchema = objectSchema({
  from: { type: "string", minLength: 1, maxLength: 4_096 },
  multiple: { type: "boolean" },
  fields: { type: "object", minProperties: 1, maxProperties: 128, additionalProperties: extractFieldSchema },
  limit: { type: "integer", minimum: 1, maximum: 1_000 }
}, ["fields"]);

const actRequestSchema = objectSchema({
  kind: { type: "string", enum: actKinds },
  targetId: pageIdProperty,
  ref: { type: "string", minLength: 1, maxLength: 256 },
  query: elementQuerySchema,
  doubleClick: { type: "boolean" },
  button: { type: "string", enum: ["left", "middle", "right"] },
  modifiers: { type: "array", items: modifierProperty, uniqueItems: true, maxItems: 4 },
  x: { type: "number", minimum: -MAXIMUM_VIEWPORT_EDGE, maximum: MAXIMUM_VIEWPORT_EDGE },
  y: { type: "number", minimum: -MAXIMUM_VIEWPORT_EDGE, maximum: MAXIMUM_VIEWPORT_EDGE },
  text: { type: "string", maxLength: MAXIMUM_ACTION_TEXT_LENGTH },
  submit: { type: "boolean" },
  slowly: { type: "boolean" },
  key: keyProperty,
  delayMs: { type: "integer", minimum: 0, maximum: 5_000 },
  startRef: { type: "string", minLength: 1, maxLength: 256 },
  endRef: { type: "string", minLength: 1, maxLength: 256 },
  values: { type: "array", items: { type: "string", maxLength: 16_384 }, minItems: 1, maxItems: 100 },
  fields: { type: "array", items: { type: "object" }, maxItems: 128 },
  width: { type: "integer", minimum: 1, maximum: MAXIMUM_VIEWPORT_EDGE },
  height: { type: "integer", minimum: 1, maximum: MAXIMUM_VIEWPORT_EDGE },
  timeMs: { type: "integer", minimum: 0, maximum: MAXIMUM_WAIT_MILLISECONDS },
  direction: { type: "string", enum: ["up", "down", "left", "right"] },
  pixels: { type: "integer", minimum: 1, maximum: MAX_BROWSER_SCROLL_PIXELS },
  deltaX: { type: "number", minimum: -MAX_BROWSER_SCROLL_PIXELS, maximum: MAX_BROWSER_SCROLL_PIXELS },
  deltaY: { type: "number", minimum: -MAX_BROWSER_SCROLL_PIXELS, maximum: MAX_BROWSER_SCROLL_PIXELS },
  selector: selectorProperty,
  url: { type: "string", minLength: 1, maxLength: 8_192 },
  loadState: { type: "string", enum: ["load", "domcontentloaded", "networkidle"] },
  textGone: { type: "string", minLength: 1, maxLength: MAXIMUM_ACTION_TEXT_LENGTH },
  timeoutMs: { type: "integer", minimum: 1, maximum: MAXIMUM_WAIT_MILLISECONDS },
  fn: { type: "string", minLength: 1, maxLength: 64 * 1024 }
}, ["kind"]);

const unifiedSchema = objectSchema({
  resultId: { type: "string", minLength: 1, maxLength: 128 },
  offset: { type: "integer", minimum: 0, maximum: 2_000_000 },
  action: { type: "string", enum: unifiedActions },
  ...renderFields,
  backend: { type: "string", enum: ["external", "sidebar", "user-browser"], description: "Only setBackend: save the global Browser presentation mode; modes keep separate profiles and tabs." },
  proxyServer: { type: "string", minLength: 1, maxLength: 2048, description: "Only start in external mode: a proxy URL without credentials." },
  proxyAllowedHostnames: { type: "array", items: { type: "string", minLength: 1, maxLength: 255 }, minItems: 1, maxItems: 32, description: "Only proxied start: public DNS names or *.example.com; omission denies navigation." },
  profile: { type: "string", minLength: 1, maxLength: 256 },
  target: { type: "string", enum: ["sandbox", "host", "node"] },
  node: { type: "string", minLength: 1, maxLength: 512 },
  url: { type: "string", minLength: 1, maxLength: 8_192 },
  targetId: pageIdProperty,
  label: { type: "string", minLength: 1, maxLength: 256 },
  limit: { type: "integer", minimum: 1, maximum: 1_000 },
  maxChars: { type: "integer", minimum: 0, maximum: 200_000 },
  mode: { type: "string", enum: ["efficient"] },
  snapshotFormat: { type: "string", enum: ["aria", "ai"] },
  refs: { type: "string", enum: ["role", "aria"] },
  interactive: { type: "boolean" },
  compact: { type: "boolean" },
  depth: { type: "integer", minimum: 0, maximum: 64 },
  selector: selectorProperty,
  frame: { type: "string", minLength: 1, maxLength: 4_096 },
  labels: { type: "boolean" },
  urls: { type: "boolean" },
  fullPage: { type: "boolean" },
  ref: { type: "string", minLength: 1, maxLength: 256 },
  type: { type: "string", enum: ["png", "jpeg"] },
  level: { type: "string", minLength: 1, maxLength: 32 },
  paths: { type: "array", items: { type: "string", minLength: 1, maxLength: 512 }, maxItems: 16 },
  inputRef: { type: "string", minLength: 1, maxLength: 256 },
  query: elementQuerySchema,
  timeoutMs: { type: "integer", minimum: 1, maximum: 60_000, description: "Up to 60 seconds for render, 30 seconds for page actions." },
  dialogId: { type: "string", minLength: 1, maxLength: 256, description: "For a page-dialog barrier returned by act, pass that barrier's exact dialogId with accept." },
  accept: { type: "boolean" },
  promptText: { type: "string", maxLength: MAXIMUM_ACTION_TEXT_LENGTH },
  filter: { type: "string", maxLength: 4_096 },
  clear: { type: "boolean" },
  extract: extractSchema,
  recipeId: { type: "string", minLength: 1, maxLength: 256 },
  inputs: { type: "object", additionalProperties: true },
  site: { type: "string", minLength: 1, maxLength: 256 },
  intent: { type: "string", maxLength: 4_096 },
  deferValidation: { type: "boolean" },
  recipeDraft: { type: "object", additionalProperties: true },
  siteGuideDraft: { type: "object", additionalProperties: true },
  request: actRequestSchema,
  steps: { type: "array", items: { type: "object", additionalProperties: true }, minItems: 1, maxItems: BATCH_MAX_STEPS },
  commands: { type: "array", items: cdpCommandSchema, minItems: 1, maxItems: 20 },
  pages: { type: "array", items: { type: "string", minLength: 1, maxLength: 8_192 }, minItems: 1, maxItems: READ_MAX_PAGES },
  keep: { type: "boolean" },
  afterSnapshot: afterSnapshotSchema
}, ["action"]);

interface BrowserRecipeStep {
  readonly action: "navigate" | "click" | "type" | "select" | "wait" | "extract" | "evaluate" | "requests" | "responseBody";
  readonly url?: string;
  readonly selector?: string;
  readonly fn?: string;
  readonly value?: string;
  readonly values?: readonly string[];
  readonly submit?: boolean;
  readonly loadState?: "load" | "domcontentloaded" | "networkidle";
  readonly textGone?: string;
  readonly timeoutMs?: number;
  readonly filter?: string;
  readonly maxChars?: number;
  readonly extract?: BrowserExtractSpec;
  readonly as?: string;
  readonly optional?: boolean;
  readonly guard?: BrowserPageGuard;
  readonly expect?: BrowserRecipeExpectation;
}

interface BrowserRecipeExpectation {
  readonly minCount?: number;
  readonly requiredFields?: readonly string[];
  readonly equals?: Readonly<Record<string, string | number | boolean>>;
}

interface BrowserRecipe {
  readonly id: string;
  readonly match?: readonly string[];
  readonly description?: string;
  readonly access?: "read" | "write";
  readonly validation?: { readonly site: string; readonly state: "candidate" | "active" | "suspended"; readonly profile?: string };
  readonly inputs?: Readonly<Record<string, { readonly required?: boolean }>>;
  readonly steps: readonly BrowserRecipeStep[];
  readonly output?: string;
}

interface BrowserSiteGuide {
  readonly site: string;
  readonly auth?: string;
  readonly entry?: Readonly<Record<string, string>>;
  readonly pages?: readonly unknown[];
  readonly recipes?: readonly string[];
  readonly notes?: string;
  readonly [key: string]: unknown;
}

export interface BrowserUserKnowledgeLayer {
  readonly recipes?: readonly unknown[];
  readonly siteGuides?: readonly unknown[];
  readonly catalogVersion?: number;
  listExperiences?(site: string): Promise<readonly BrowserExperience[]>;
  recordExperience?(input: Pick<BrowserExperience, "site" | "actions">, assertCurrent: () => void): Promise<BrowserExperience>;
  save(input: {
    readonly site: string;
    readonly recipe: Readonly<Record<string, unknown>>;
    readonly siteGuide?: Readonly<Record<string, unknown>>;
    readonly assertCurrent?: () => void;
    readonly expectedRecipe?: string | null;
  }): Promise<void>;
}

interface BrowserBuiltinCatalog {
  readonly recipes: ReadonlyMap<string, BrowserRecipe>;
  readonly guides: ReadonlyMap<string, BrowserSiteGuide>;
}
let cachedCatalog: BrowserBuiltinCatalog | undefined;

function builtinBrowserCatalog(): BrowserBuiltinCatalog {
  if (cachedCatalog) return cachedCatalog;
  const recipes = new Map<string, BrowserRecipe>();
  const guides = new Map<string, BrowserSiteGuide>();
  for (const raw of BUILTIN_BROWSER_RECIPES) {
    if (!isRecord(raw)) throw new Error("Built-in Browser recipe is invalid.");
    const recipe = freezeBrowserCatalogData(validateRecipe(raw));
    if (recipes.has(recipe.id)) throw new Error(`Built-in Browser recipe '${recipe.id}' is duplicated.`);
    recipes.set(recipe.id, recipe);
  }
  for (const value of [ARXIV_ADAPTER_RECIPE, STACK_OVERFLOW_ADAPTER_RECIPE, ...EXTRA_PUBLIC_BROWSER_ADAPTERS.map(adapter => adapter.recipe)]) {
    if (recipes.has(value.id)) throw new Error(`Built-in Browser adapter '${value.id}' is duplicated.`);
    recipes.set(value.id, value);
  }
  for (const raw of BUILTIN_BROWSER_SITE_GUIDES) {
    if (!isRecord(raw)) throw new Error("Built-in Browser site guide is invalid.");
    const guide = freezeBrowserCatalogData(validateSiteGuide(raw));
    if (guides.has(guide.site)) throw new Error(`Built-in Browser site guide '${guide.site}' is duplicated.`);
    guides.set(guide.site, guide);
  }
  cachedCatalog = { recipes, guides };
  return cachedCatalog;
}

interface BrowserRecipeTaskState {
  readonly owner?: Pick<BridgeToolCallContext, "sessionId" | "targetId" | "generation" | "providerGeneration">;
  readonly verified: Map<string, {
    readonly site: string; readonly content: string; readonly profile: string; readonly epoch: string;
    readonly extension?: UserBrowserRecipeTarget; readonly verifyPage?: () => Promise<void>;
    readonly expectedRecipe: string | null;
  }>;
  readonly remoteVerified: Map<string, { readonly site: string; readonly digest: string; readonly epoch: string }>;
  readonly failed: Set<string>; readonly repairs: Set<string>; readonly recorder: BrowserExperienceRecorder;
  readonly hints: Set<string>; readonly discovered: Map<string, string>;
}

/**
 * The public, generation-independent Browser tool catalog.  Orchestrator projects
 * this same descriptor set through ToolService and installs it in the Pi MCP
 * bridge, so the UI never advertises a different surface from the one the
 * agent can actually call.
 */
const BROWSER_RUNTIME_TOOLS: readonly McpToolDescriptor[] = [
  tool(
    "browser",
    "Unified browser automation entry point covering lifecycle, profiles, tabs, snapshots, isolated HTML rendering, navigation, interactions, diagnostics, extraction, resources, and reusable recipes.",
    unifiedSchema,
    true
  ),
  tool("list_pages", "List the live browser pages and their opaque IDs.", objectSchema({}), false),
  tool("open_page", "Open a browser page, optionally navigating to an HTTP(S) URL.", objectSchema({
    url: { type: "string", minLength: 1, maxLength: 8_192, description: "Optional HTTP(S) URL without embedded credentials." }
  }), true),
  tool("snapshot", "Read a page's current accessibility snapshot and bounded screenshot before choosing an action.", objectSchema({
    page_id: pageIdProperty
  }, ["page_id"]), false),
  tool("screenshot", "Capture a bounded PNG or JPEG screenshot from a browser page.", objectSchema({
    page_id: pageIdProperty,
    full_page: { type: "boolean", description: "Capture the full scrollable page instead of the viewport." }
  }, ["page_id"]), false),
  tool("pdf", "Render a bounded in-memory PDF from a browser page.", objectSchema({
    page_id: pageIdProperty
  }, ["page_id"]), false),
  tool("console_messages", "Read retained, sanitized console messages without inspecting argument handles.", objectSchema({
    page_id: pageIdProperty,
    limit: { type: "integer", minimum: 1, maximum: MAXIMUM_DIAGNOSTIC_READ_LIMIT }
  }, ["page_id"]), false),
  tool("http_requests", "Read sanitized HTTP request summaries without headers, cookies, bodies, or responses.", objectSchema({
    page_id: pageIdProperty,
    limit: { type: "integer", minimum: 1, maximum: MAXIMUM_DIAGNOSTIC_READ_LIMIT }
  }, ["page_id"]), false),
  tool("navigate", "Navigate an existing page to an HTTP(S) URL.", objectSchema({
    page_id: pageIdProperty,
    url: { type: "string", minLength: 1, maxLength: 8_192, description: "HTTP(S) URL without embedded credentials." }
  }, ["page_id", "url"]), true),
  tool("click", "Click one element on a browser page.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty
  }, ["page_id", "selector"]), true),
  tool("double_click", "Double-click one element on a browser page.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty
  }, ["page_id", "selector"]), true),
  tool("right_click", "Right-click one element on a browser page.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty
  }, ["page_id", "selector"]), true),
  tool("hover", "Move the pointer over one element on a browser page.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty
  }, ["page_id", "selector"]), true),
  tool("drag", "Drag one element onto another element.", objectSchema({
    page_id: pageIdProperty,
    source_selector: selectorProperty,
    target_selector: selectorProperty
  }, ["page_id", "source_selector", "target_selector"]), true),
  tool("type_text", "Replace an input's value and optionally press Enter.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty,
    text: { type: "string", maxLength: MAXIMUM_ACTION_TEXT_LENGTH, description: "Text to enter. Never place secrets here unless the user explicitly supplied them for this action." },
    submit: { type: "boolean", description: "Press Enter after filling the input." }
  }, ["page_id", "selector", "text"]), true),
  tool("fill", "Replace an input's value without submitting it.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty,
    text: { type: "string", maxLength: MAXIMUM_ACTION_TEXT_LENGTH }
  }, ["page_id", "selector", "text"]), true),
  tool("press", "Press one key on the active browser page.", objectSchema({
    page_id: pageIdProperty,
    key: keyProperty
  }, ["page_id", "key"]), true),
  tool("hotkey", "Press one key with an optional, unique set of modifiers.", objectSchema({
    page_id: pageIdProperty,
    key: keyProperty,
    modifiers: { type: "array", items: modifierProperty, uniqueItems: true, maxItems: 4 }
  }, ["page_id", "key"]), true),
  tool("scroll", "Scroll the active browser page by bounded pixel deltas.", objectSchema({
    page_id: pageIdProperty,
    delta_x: { type: "number", minimum: -MAXIMUM_SCROLL_DELTA, maximum: MAXIMUM_SCROLL_DELTA },
    delta_y: { type: "number", minimum: -MAXIMUM_SCROLL_DELTA, maximum: MAXIMUM_SCROLL_DELTA }
  }, ["page_id", "delta_x", "delta_y"]), true),
  tool("resize", "Resize the browser viewport within safe dimensions.", objectSchema({
    page_id: pageIdProperty,
    width: { type: "integer", minimum: 1, maximum: MAXIMUM_VIEWPORT_EDGE },
    height: { type: "integer", minimum: 1, maximum: MAXIMUM_VIEWPORT_EDGE }
  }, ["page_id", "width", "height"]), true),
  tool("wait", "Wait for a bounded duration on the active browser page.", objectSchema({
    page_id: pageIdProperty,
    milliseconds: { type: "integer", minimum: 0, maximum: MAXIMUM_WAIT_MILLISECONDS }
  }, ["page_id", "milliseconds"]), true),
  tool("select_option", "Select an option value in a select element.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty,
    value: { type: "string", maxLength: 16_384 }
  }, ["page_id", "selector", "value"]), true),
  tool("go_back", "Navigate one page back in browser history.", objectSchema({ page_id: pageIdProperty }, ["page_id"]), true),
  tool("reload", "Reload an existing browser page.", objectSchema({ page_id: pageIdProperty }, ["page_id"]), true),
  tool("close_page", "Close an existing browser page.", objectSchema({ page_id: pageIdProperty }, ["page_id"]), true),
  tool("upload_artifact", "Set a durable Joko artifact on a page's file input without exposing its service-local path.", objectSchema({
    page_id: pageIdProperty,
    selector: selectorProperty,
    artifact_id: { type: "string", minLength: 1, maxLength: 512, description: "Artifact ID already present in the Joko session or workspace." }
  }, ["page_id", "selector", "artifact_id"]), true),
  tool("list_transfers", "List recent browser uploads and downloads without exposing service-local paths.", objectSchema({
    page_id: { ...pageIdProperty, description: "Optional page filter." }
  }), false)
];

/** Progressive public Browser discovery. Nested runtime tools never enter a new Pi grant directly. */
export const BROWSER_TOOLS: readonly McpToolDescriptor[] = [
  tool(
    "list_tools",
    "Discover Browser automation categories and the shared rules for a selected category.",
    objectSchema({ category: { type: "string", enum: ["browser"] } }),
    true
  ),
  tool(
    "call_tool",
    "Call a nested Browser tool discovered through list_tools.",
    objectSchema({
      name: { type: "string", minLength: 1, maxLength: 128 },
      args: { type: "object", additionalProperties: true }
    }, ["name", "args"]),
    true
  )
];

/** Makes the independently supervised Browser Provider callable by Pi. */
export class BrowserToolBridgeProvider implements BridgeToolProvider {
  readonly id = BROWSER_BRIDGE_PROVIDER_ID;
  readonly policySubject = "browser" as const;
  readonly tools = BROWSER_TOOLS;
  nestedRuntimeTools() {
    // The other descriptors are internal implementations of this single public action.
    const tool = BROWSER_RUNTIME_TOOLS[0];
    return tool?.name === "browser" ? [{ category: "browser", name: tool.name, description: tool.description,
      inputSchema: tool.inputSchema, entryTool: "call_tool" }] : [];
  }
  readonly #browser: BrowserProvider;
  readonly #renderer: BrowserRenderHost | undefined;
  readonly #transfers: BrowserTransferCoordinator;
  readonly #artifacts: ArtifactStore;
  readonly #state: OperationalBrowserState | undefined;
  readonly #enabledForNewSessions: (targetId: string) => boolean;
  readonly #isRecipeSessionRetired: ((sessionId: string) => boolean) | undefined;
  readonly #remoteNodes: BrowserRemoteNodeRouter | undefined;
  readonly #localNodeId: string | undefined;
  readonly #userKnowledge: BrowserUserKnowledgeLayer | undefined;
  readonly #activeMode: (() => BrowserAutomationMode) | undefined;
  readonly #userBrowser: UserBrowserBackend | undefined;
  readonly #setBackend: ((mode: BrowserAutomationMode, assertCurrent: () => void) => Promise<BrowserAutomationMode>) | undefined;
  readonly #recipes = new Map<string, BrowserRecipe>();
  readonly #adapterFetch: typeof fetch;
  readonly #stackOverflowSearch = new StackOverflowPublicSearch();
  readonly #siteGuides = new Map<string, BrowserSiteGuide>();
  readonly #builtin = builtinBrowserCatalog();
  readonly #userRecipeIds = new Set<string>();
  readonly #userSiteGuideIds = new Set<string>();
  readonly #recipeTasks = new Map<string, BrowserRecipeTaskState>();
  readonly #marketHints = new Map<string, string>();
  #knowledgeVersion: number | undefined;
  #tail: Promise<void> = Promise.resolve();
  #activeContext: BridgeToolCallContext | undefined;
  #activePageIds = new Set<string>();
  readonly #results = new BrowserResultCache();
  #resultEpoch = "";
  #remoteResultActive = false;
  #previewRead = false;
  #extensionChecks: Map<string, () => Promise<void>> | undefined;

  constructor(input: {
    readonly browser: BrowserProvider;
    readonly renderer?: BrowserRenderHost;
    readonly transfers: BrowserTransferCoordinator;
    readonly artifacts: ArtifactStore;
    readonly state?: OperationalBrowserState;
    readonly enabledForNewSessions?: (targetId: string) => boolean;
    readonly isRecipeSessionRetired?: (sessionId: string) => boolean;
    readonly remoteNodes?: BrowserRemoteNodeRouter;
    readonly localNodeId?: string;
    readonly adapterFetch?: typeof fetch;
    readonly userKnowledge?: BrowserUserKnowledgeLayer;
    readonly activeMode?: () => BrowserAutomationMode;
    readonly userBrowser?: UserBrowserBackend;
    readonly setBackend?: (mode: BrowserAutomationMode, assertCurrent: () => void) => Promise<BrowserAutomationMode>;
  }) {
    this.#browser = input.browser;
    this.#renderer = input.renderer;
    this.#transfers = input.transfers;
    this.#artifacts = input.artifacts;
    this.#state = input.state;
    this.#enabledForNewSessions = input.enabledForNewSessions ?? (() => true);
    this.#isRecipeSessionRetired = input.isRecipeSessionRetired;
    this.#remoteNodes = input.remoteNodes;
    this.#localNodeId = input.localNodeId;
    this.#adapterFetch = input.adapterFetch ?? fetch;
    this.#userKnowledge = input.userKnowledge;
    this.#activeMode = input.activeMode;
    this.#userBrowser = input.userBrowser;
    this.#setBackend = input.setBackend;
    this.#refreshKnowledge(true);
  }

  get generation(): number {
    // A cold Browser has not launched a Playwright generation yet, but the
    // bridge still needs a valid immutable generation so Pi can discover the
    // explicit lifecycle actions without opening a window at startup.
    return Math.max(1, this.#browser.generation);
  }

  get available(): boolean {
    return true;
  }

  get includeInSnapshot(): boolean {
    return true;
  }

  includeForTarget(targetId: string): boolean {
    return this.#enabledForNewSessions(targetId);
  }

  callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    context?: BridgeToolCallContext,
    directoryPages?: ReadonlySet<string>
  ): Promise<BridgeToolCallResult> {
    const task = this.#tail.then(
      () => this.#executeWithContext(name, arguments_, signal, context, directoryPages),
      () => this.#executeWithContext(name, arguments_, signal, context, directoryPages)
    );
    this.#tail = task.then(() => undefined, () => undefined);
    return task;
  }

  async #executeWithContext(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext | undefined,
    directoryPages?: ReadonlySet<string>
  ): Promise<BridgeToolCallResult> {
    this.#activeContext = context;
    this.#extensionChecks = new Map();
    this.#previewRead = false;
    this.#activePageIds = new Set<string>();
    this.#remoteResultActive = false;
    try {
      this.#syncResultEpoch();
      this.#refreshKnowledge();
      if (context !== undefined && (
        !Number.isSafeInteger(context.providerGeneration) || (context.providerGeneration ?? 0) < 1 ||
        !/^[a-f0-9]{64}$/u.test(context.requestIdentity ?? "") ||
        !/^[a-f0-9]{64}$/u.test(context.effectIdentity ?? "") ||
        !/^sha256:[a-f0-9]{64}$/u.test(context.requestBodyHash ?? "")
      )) throw new Error("Browser bridge request authority is invalid.");
      this.#assertSessionContext();
      let result = await this.#execute(name, arguments_, signal, directoryPages);
      signal?.throwIfAborted();
      this.#assertSessionContext();
      for (const pageId of this.#activePageIds) this.#assertPageContext(pageId);
      result = await this.#observeBrowserFlow(name, arguments_, result, signal);
      signal?.throwIfAborted(); this.#assertSessionContext();
      for (const pageId of this.#activePageIds) this.#assertPageContext(pageId);
      const payload = result.structuredContent;
      if (isRecord(payload) && payload["ok"] === true && typeof payload["action"] === "string" && "data" in payload) {
        const extension = this.#currentMode() === "user-browser";
        const source: BrowserResultSource = { owner: this.#resultOwner(), epoch: this.#syncResultEpoch(),
          previewRead: this.#previewRead, pages: extension ? [...(this.#extensionChecks?.keys() ?? [])] : [...this.#activePageIds],
          ...(extension ? { extensionChecks: [...(this.#extensionChecks?.values() ?? [])] } : {}) };
        const bounded = boundedBrowserResult({ ok: true, action: payload["action"], data: payload["data"] }, result.content.filter(item => !(isRecord(item) && item["type"] === "text")),
          context?.projectRead || this.#remoteResultActive || (extension && !this.#extensionChecks) ? undefined : { cache: this.#results, source });
        const projected = name === "call_tool" ? { content: bounded.content, isError: bounded.isError } : bounded;
        return result.hostArtifacts === undefined ? projected : { ...projected, hostArtifacts: result.hostArtifacts };
      }
      return result;
    } catch (error) {
      this.#recipeTasks.get(this.#resultOwner())?.recorder.clear();
      this.#results.clearOwner(this.#resultOwner());
      throw error;
    } finally {
      this.#activeContext = undefined;
      this.#extensionChecks = undefined;
      this.#activePageIds = new Set<string>();
      this.#remoteResultActive = false;
    }
  }

  async #execute(
    name: string,
    rawInput: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    directoryPages?: ReadonlySet<string>
  ): Promise<BridgeToolCallResult> {
    signal?.throwIfAborted();
    const input = name === "browser" ? normalizeUnifiedBrowserArgs(rawInput) : rawInput;
    assertKnownArguments(name, input);
    switch (name) {
      case "list_tools": {
        const category = optionalEnum(input, "category", ["browser"] as const);
        if (category === undefined) {
          return publicTextResult({
            ok: true,
            categories: [{ name: "browser", tool_count: 1 }],
            hint: "Call list_tools with category 'browser' to discover its nested tool and shared rules."
          });
        }
        const nested = BROWSER_RUNTIME_TOOLS[0];
        if (nested === undefined || nested.name !== "browser") throw new Error("Browser nested catalog is unavailable.");
        return publicTextResult({
          ok: true,
          category,
          tools: [{
            name: nested.name,
            description: nested.description,
            rules: ["browser-workflow", "recipe-author"]
          }],
          rules: {
            "browser-workflow": BROWSER_WORKFLOW_RULES,
            "recipe-author": BROWSER_RECIPE_AUTHOR_RULES
          },
          hint: "Call call_tool with the discovered name and an args object. Each rule body is bundled once in the top-level rules map."
        });
      }
      case "call_tool": {
        const nestedName = requiredString(input, "name", 128);
        const args = requiredRecord(input, "args");
        if (nestedName !== "browser") {
          return publicTextResult({
            ok: false,
            errorCode: "UNKNOWN_TOOL",
            data: { requested: nestedName, available: ["browser"], hint: "Call list_tools to discover nested tools." }
          }, true);
        }
        try {
          return await this.#execute("browser", args, signal);
        } catch (error) {
          return publicTextResult({
            ok: false,
            errorCode: "INVALID_ARGS",
            data: {
              tool: "browser",
              validation_errors: [error instanceof Error ? error.message : String(error)],
              schema: unifiedSchema,
              hint: "Correct the arguments using the schema and retry."
            }
          }, true);
        }
      }
      case "browser":
        return this.#executeUnified(input, signal, directoryPages, true);
      case "list_pages":
        return this.#withLease(async () => textResult({ pages: (await this.#listVisiblePages()).map(publicPage) }));
      case "open_page": {
        const candidate = optionalString(input, "url", 8_192);
        const url = candidate === undefined ? undefined : agentUrl(candidate);
        return this.#openOwnedPage(url, undefined, (page) => textResult({ page: publicPage(page) }));
      }
      case "snapshot": {
        const pageId = requiredString(input, "page_id", 512);
        this.#assertPageContext(pageId);
        return this.#withLease(async (lease) => {
          const snapshot = await this.#browser.snapshot(pageId, lease);
          const inline = await browserInlineImage(boundedInlineBytes(snapshot.screenshot, "Browser snapshot screenshot"), "image/png");
          await this.#recordScreenshot(pageId, inline.original);
          return {
            content: [
              { type: "text", text: JSON.stringify({ page: publicPage(snapshot.page), accessibility: snapshot.aria }) },
              inline.image
            ],
            structuredContent: { page: publicPage(snapshot.page), accessibility: snapshot.aria },
            isError: false
          };
        });
      }
      case "screenshot": {
        const pageId = requiredString(input, "page_id", 512);
        this.#assertPageContext(pageId);
        const fullPage = optionalBoolean(input, "full_page");
        return this.#withLease(async (lease) => {
          const screenshot = boundedInlineBytes(
            await this.#browser.captureScreenshot(pageId, lease, fullPage === undefined ? {} : { fullPage }),
            "Browser screenshot"
          );
          const inline = await browserInlineImage(screenshot, "image/png");
          await this.#recordScreenshot(pageId, inline.original);
          return {
            content: [inline.image],
            structuredContent: {
              media_type: inline.metadata.mediaType,
              byte_size: inline.metadata.bytes,
              ...(inline.metadata.originalBytes !== undefined ? { original_bytes: inline.metadata.originalBytes } : {}),
              full_page: fullPage ?? false
            },
            isError: false
          };
        });
      }
      case "pdf": {
        const pageId = requiredString(input, "page_id", 512);
        this.#assertPageContext(pageId);
        return this.#withLease(async (lease) => {
          const pdf = boundedInlineBytes(await this.#browser.capturePdf(pageId, lease), "Browser PDF");
          const data = Buffer.from(pdf).toString("base64");
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ media_type: "application/pdf", encoding: "base64", data })
            }],
            structuredContent: {
              media_type: "application/pdf",
              encoding: "base64",
              byte_size: pdf.byteLength
            },
            isError: false
          };
        });
      }
      case "console_messages": {
        const pageId = requiredString(input, "page_id", 512);
        this.#assertPageContext(pageId);
        const limit = optionalInteger(input, "limit", 1, MAXIMUM_DIAGNOSTIC_READ_LIMIT);
        return this.#withPageReadLease(pageId, async (lease) => textResult({
          messages: (await this.#browser.readConsoleMessages(
            pageId,
            lease,
            limit === undefined ? {} : { limit }
          )).map(publicConsoleMessage)
        }));
      }
      case "http_requests": {
        const pageId = requiredString(input, "page_id", 512);
        this.#assertPageContext(pageId);
        const limit = optionalInteger(input, "limit", 1, MAXIMUM_DIAGNOSTIC_READ_LIMIT);
        return this.#withPageReadLease(pageId, async (lease) => textResult({
          requests: (await this.#browser.readHttpRequestSummaries(
            pageId,
            lease,
            limit === undefined ? {} : { limit }
          )).map(publicHttpRequestSummary)
        }));
      }
      case "navigate":
        return this.#act(input, { type: "navigate", url: agentUrl(requiredString(input, "url", 8_192)) });
      case "click":
        return this.#act(input, { type: "click", selector: agentSelector(input) });
      case "double_click":
        return this.#act(input, { type: "doubleClick", selector: agentSelector(input) });
      case "right_click":
        return this.#act(input, { type: "rightClick", selector: agentSelector(input) });
      case "hover":
        return this.#act(input, { type: "hover", selector: agentSelector(input) });
      case "drag":
        return this.#act(input, {
          type: "drag",
          sourceSelector: requiredString(input, "source_selector", 4_096),
          targetSelector: requiredString(input, "target_selector", 4_096)
        });
      case "type_text": {
        const selector = agentWritableSelector(input);
        return this.#act(input, {
          type: "type",
          selector,
          text: requiredString(input, "text", MAXIMUM_ACTION_TEXT_LENGTH, true),
          ...(input["submit"] === undefined ? {} : { submit: requiredBoolean(input, "submit") })
        });
      }
      case "fill":
        return this.#act(input, {
          type: "fill",
          selector: agentWritableSelector(input),
          text: requiredString(input, "text", MAXIMUM_ACTION_TEXT_LENGTH, true)
        });
      case "press":
        return this.#act(input, { type: "press", key: agentKey(input) });
      case "hotkey":
        {
          const modifiers = optionalModifiers(input, "modifiers");
          return this.#act(input, {
            type: "hotkey",
            key: agentKey(input),
            ...(modifiers === undefined ? {} : { modifiers })
          });
        }
      case "scroll":
        return this.#act(input, {
          type: "scroll",
          deltaX: requiredBoundedNumber(input, "delta_x", MAXIMUM_SCROLL_DELTA),
          deltaY: requiredBoundedNumber(input, "delta_y", MAXIMUM_SCROLL_DELTA)
        });
      case "resize":
        return this.#act(input, {
          type: "resize",
          width: requiredInteger(input, "width", 1, MAXIMUM_VIEWPORT_EDGE),
          height: requiredInteger(input, "height", 1, MAXIMUM_VIEWPORT_EDGE)
        });
      case "wait":
        return this.#act(input, {
          type: "wait",
          milliseconds: requiredInteger(input, "milliseconds", 0, MAXIMUM_WAIT_MILLISECONDS)
        });
      case "select_option":
        return this.#act(input, {
          type: "select",
          selector: agentSelector(input),
          value: requiredString(input, "value", 16_384, true)
        });
      case "go_back":
        return this.#act(input, { type: "back" });
      case "reload":
        return this.#act(input, { type: "reload" });
      case "close_page": {
        const pageId = requiredString(input, "page_id", 512);
        return this.#closeOwnedPage(pageId, () => textResult({ closed_page_id: pageId }));
      }
      case "upload_artifact": {
        const pageId = requiredString(input, "page_id", 512);
        const selector = agentSelector(input);
        const artifactId = requiredString(input, "artifact_id", 512);
        const uploadOwner = this.#uploadOwner(pageId, [artifactId], signal);
        const artifact = await this.#artifacts.get(artifactId);
        this.#assertUploadArtifact(artifactId);
        const transfer = await this.#transfers.upload(artifact, pageId, selector, uploadOwner);
        this.#assertPageContext(pageId);
        return textResult({ transfer: publicTransfer(transfer) });
      }
      case "list_transfers": {
        const pageId = optionalString(input, "page_id", 512);
        if (pageId !== undefined) this.#assertPageContext(pageId);
        const visiblePageIds = pageId === undefined && this.#activeContext !== undefined
          ? new Set((await this.#listVisiblePages()).map((page) => page.id))
          : undefined;
        return textResult({
          transfers: this.#transfers.list(pageId === undefined ? {} : { pageId })
            .filter((transfer) => visiblePageIds === undefined || visiblePageIds.has(transfer.pageId))
            .map(publicTransfer)
        });
      }
      default:
        throw new Error("Browser bridge tool is not available in this generation.");
    }
  }

  async #executeUnified(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    directoryPages?: ReadonlySet<string>,
    captureActionDownloads = false,
    imageCount = 1
  ): Promise<BridgeToolCallResult> {
    signal?.throwIfAborted();
    const action = requiredEnum(input, "action", unifiedActions);
    const hasProxy = validateBrowserActionOptions(action, input);
    // Batch options are assigned during preflight so the snapshot belongs to the final step's receipt.
    const afterSnapshot = action === "batch" ? undefined : optionalRecord(input, "afterSnapshot");
    if (afterSnapshot !== undefined) {
      if (!supportsAfterSnapshot(action, input)) {
        throw new Error("afterSnapshot requires act (excluding close), open, navigate, upload, cdp or a batch ending in a supported action.");
      }
      validateBrowserSchema(afterSnapshot, afterSnapshotSchema, "Browser afterSnapshot");
    }
    if (hasProxy) parseBrowserProxyServer(input["proxyServer"], input["proxyAllowedHostnames"]);
    if (input["target"] === "node" && (action === "setBackend" || hasProxy)) throw new Error("This remote Browser route does not advertise mode switching or proxy startup.");
    const assertCurrent = () => { signal?.throwIfAborted(); this.#assertSessionContext(); };
    if (action === "render") {
      const result = await renderBrowserPreview(input, this.#renderer, this.#activeContext, assertCurrent, signal);
      return result.ok ? this.#mixedResult(action, result.data, result.images) : browserError(action, result.data);
    }
    rejectRenderFields(input);
    let primary: BridgeToolCallResult;
    let extensionGuard: (() => void) | undefined;
    try {
      if (input["target"] === "node") return await this.#executeRemote(action, input, signal);
      const activeMode = this.#currentMode();
      assertUnifiedRoute(input, activeMode);
      if (action === "read" && activeMode === "user-browser") return this.#executeRead(input, signal);
      if (afterSnapshot && activeMode === "user-browser") extensionGuard = this.#extensionGuard(signal);
      primary = activeMode === "user-browser" && !USER_BROWSER_BRIDGE_BYPASS_ACTIONS.has(action)
        ? await this.#executeUserBrowser(action, input, imageCount, signal)
        : await this.#executeUnifiedPrimary(action, input, hasProxy, assertCurrent, signal, directoryPages, captureActionDownloads, imageCount);
    } catch (error) {
      const failure = error instanceof BrowserScreenshotSizeError ? new BrowserScreenshotError("BROWSER_SCREENSHOT_TOO_LARGE") : error;
      if (!(failure instanceof BrowserScreenshotError)) throw error;
      assertCurrent();
      return browserError(action, { errorCode: failure.code, message: failure.message });
    }
    if (afterSnapshot === undefined || primary.isError || primary.structuredContent?.["ok"] !== true) {
      return primary;
    }
    return this.#attachAfterSnapshot(action, input, primary, afterSnapshot, signal, extensionGuard);
  }

  async #executeUnifiedPrimary(
    action: BrowserAutomationAction,
    input: Readonly<Record<string, unknown>>,
    hasProxy: boolean,
    assertCurrent: () => void,
    signal: AbortSignal | undefined,
    directoryPages?: ReadonlySet<string>,
    captureActionDownloads = false,
    imageCount = 1
  ): Promise<BridgeToolCallResult> {
    switch (action) {
      case "readResult": {
        const id = requiredString(input, "resultId", 128), owner = this.#resultOwner();
        const source = this.#results.source(id, owner);
        if (!source || source.epoch !== this.#syncResultEpoch()) { const value = this.#results.read(id, owner, 0, 1); return { ...publicTextResult(value, true), structuredContent: value }; }
        const pageId = optionalString(input, "targetId", 512);
        if (pageId !== undefined && !source.pages.includes(pageId)) return browserError(action, { message: "This result belongs to another Browser page." });
        const read = async (): Promise<McpCallResult> => {
          assertCurrent();
          const value = this.#results.read(id, owner, optionalInteger(input, "offset", 0, 2_000_000) ?? 0,
            optionalInteger(input, "maxChars", 1, 24_000) ?? 12_000);
          return { ...publicTextResult(value, value["ok"] !== true), structuredContent: value };
        };
        try {
          if (!source.pages.length && hasSecretPages()) throw new Error("Browser page reading is paused for private input.");
          if (source.extensionChecks) {
            for (const check of source.extensionChecks) { assertCurrent(); await check(); }
            if (source.epoch !== this.#syncResultEpoch()) throw new Error("The Browser result generation retired.");
            return await read();
          }
          return await this.#withLease(async () => {
            for (const page of source.pages) await this.#assertPageReadable(page, true);
            if (source.epoch !== this.#syncResultEpoch()) throw new Error("The Browser result generation retired.");
            const value = await read();
            for (const page of source.pages) await this.#assertPageReadable(page, true);
            return value;
          });
        } catch (error) { this.#results.clearOwner(owner); throw error; }
      }
      case "doctor": {
        const pages = this.#browser.running ? await this.#listVisiblePages() : [];
        const realProfile = typeof this.#browser.realProfileStatus === "function" ? this.#browser.realProfileStatus() : undefined;
        return this.#result(action, {
          healthy: this.#browser.running,
          running: this.#browser.running,
          generation: this.#browser.generation,
          target: this.#browser.targetMode,
          proxy: this.#browser.proxyState(),
          ...(realProfile === undefined ? {} : { realProfile }),
          pageCount: pages.length,
          ...(this.#browser.running ? {} : { fix: "Call action=start, then open an HTTP(S) page." })
        });
      }
      case "status": {
        const realProfile = typeof this.#browser.realProfileStatus === "function" ? this.#browser.realProfileStatus() : undefined;
        return this.#result(action, {
          running: this.#browser.running,
          generation: this.#browser.generation,
          target: this.#browser.targetMode,
          proxy: this.#browser.proxyState(),
          ...(realProfile === undefined ? {} : { realProfile }),
          pages: this.#browser.running ? (await this.#listVisiblePages(directoryPages)).map(publicPage) : []
        });
      }
      case "setBackend": {
        const requested = requiredEnum(input, "backend", ["external", "sidebar", "user-browser"] as const);
        if (this.#setBackend === undefined) throw new Error("The Browser mode owner is unavailable.");
        const backend = await this.#setBackend(requested, assertCurrent);
        assertCurrent();
        return backend === requested
          ? this.#result(action, { backend, scope: "global", persisted: true })
          : browserError(action, { backend, scope: "global", errorCode: "BROWSER_MODE_CHANGED", message: "The Browser mode changed; query status again." });
      }
      case "start": {
        if (hasProxy && this.#browser.targetMode !== "external") throw new Error("Proxy startup requires the external managed Browser.");
        const next = parseBrowserProxyServer(input["proxyServer"], input["proxyAllowedHostnames"]);
        // A route transition fences outstanding transfers before native teardown.
        if (this.#browser.running && JSON.stringify(this.#browser.captureStartOptions()) !== JSON.stringify(next.mode === "direct" ? {} : {
          proxyServer: next.server, ...(next.allowedHostnames === undefined ? {} : { proxyAllowedHostnames: next.allowedHostnames })
        })) {
          this.#transfers.fenceBeforeGeneration(this.#browser.generation + 1);
        }
        await this.#browser.start({ ...(next.mode === "direct" ? {} : { proxyServer: next.server,
          ...(next.allowedHostnames === undefined ? {} : { proxyAllowedHostnames: next.allowedHostnames }) }),
          ...(signal === undefined ? {} : { signal }), assertCurrent });
        const realProfile = typeof this.#browser.realProfileStatus === "function" ? this.#browser.realProfileStatus() : undefined;
        return this.#result(action, {
          running: true,
          generation: this.#browser.generation,
          target: this.#browser.targetMode,
          proxy: this.#browser.proxyState(),
          ...(realProfile === undefined ? {} : { realProfile })
        });
      }
      case "stop":
        await this.#assertNoForeignLivePages();
        await this.#browser.stop();
        return this.#result(action, { running: false, generation: this.#browser.generation, target: this.#browser.targetMode });
      case "profiles":
        return this.#result(action, {
          profiles: [
            { name: "sidebar", target: "sandbox", active: this.#currentMode() === "sidebar" },
            { name: "external", target: "host", active: this.#currentMode() === "external" },
            { name: "user-browser", target: "user-browser", active: this.#currentMode() === "user-browser" }
          ],
          nodes: (this.#remoteNodes?.list() ?? []).map((node) => ({
            id: node.id,
            generation: node.generation,
            available: node.available,
            capabilities: [...node.capabilities].sort()
          }))
        });
      case "tabs":
        return this.#result(action, { tabs: (await this.#listVisiblePages(directoryPages)).map(publicPage) });
      case "open": {
        const candidate = optionalString(input, "url", 8_192);
        const label = optionalString(input, "label", 256);
        const opened = await this.#openOwnedPage(
          candidate === undefined ? undefined : agentUrl(candidate),
          label,
          (page) => this.#result(action, { tab: publicPage(page) })
        );
        return this.#attachLocalSameSiteTabs(opened, directoryPages);
      }
      case "focus": {
        const pageId = this.#unifiedPageId(input);
        return this.#withLease(async (lease) => this.#result(action, {
          tab: publicPage(await this.#browser.focusPage(pageId, lease))
        }));
      }
      case "close": {
        const pageId = this.#unifiedPageId(input);
        return this.#closeOwnedPage(pageId, () => this.#result(action, { closedTargetId: pageId }));
      }
      case "snapshot": {
        const pageId = this.#unifiedPageId(input);
        return this.#withLease(async (lease) => {
          const snapshot = await this.#browser.snapshot(pageId, lease, {
            ...(input["fullPage"] === undefined ? {} : { fullPage: requiredBoolean(input, "fullPage") }),
            ...(input["selector"] === undefined ? {} : { selector: requiredString(input, "selector", 4_096) }),
            ...(input["interactive"] === undefined ? {} : { interactive: requiredBoolean(input, "interactive") }),
            ...(input["compact"] === undefined ? {} : { compact: requiredBoolean(input, "compact") }),
            ...(input["depth"] === undefined ? {} : { depth: requiredInteger(input, "depth", 0, 64) }),
            ...(input["labels"] === undefined ? {} : { labels: requiredBoolean(input, "labels") }),
            ...(input["urls"] === undefined ? {} : { urls: requiredBoolean(input, "urls") }),
            ...(input["maxChars"] === undefined ? {} : { maxChars: requiredInteger(input, "maxChars", 0, 200_000) }),
            ...(input["timeoutMs"] === undefined ? {} : { timeoutMs: requiredInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS) }),
            ...(input["frame"] === undefined ? {} : { frame: requiredString(input, "frame", 4_096) })
          });
          const inline = await browserInlineImage(snapshot.screenshot, "image/png", MAXIMUM_INLINE_BINARY_BYTES, imageCount);
          assertCurrent();
          await this.#recordScreenshot(pageId, inline.original);
          const loginWall = await this.#detectLoginWallWithLease(pageId, snapshot.page.url, lease);
          return this.#mixedResult(action, {
            ...(loginWall === null ? {} : { loginWall }),
            page: publicPage(snapshot.page),
            snapshot: snapshot.aria
          }, [inline.image]);
        });
      }
      case "screenshot": {
        const pageId = this.#unifiedPageId(input);
        const type = optionalEnum(input, "type", ["png", "jpeg"] as const) ?? "png";
        const target = unifiedElementTarget(input);
        const selector = hasElementTarget(target) ? this.#browser.resolveElementSelector(pageId, target) : undefined;
        return this.#withLease(async (lease) => {
          const bytes = await this.#browser.captureScreenshot(pageId, lease, {
            ...(input["fullPage"] === undefined ? {} : { fullPage: requiredBoolean(input, "fullPage") }),
            ...(selector === undefined ? {} : { selector }),
            ...(input["labels"] === undefined ? {} : { labels: requiredBoolean(input, "labels") }),
            type
          });
          const mimeType = type === "jpeg" ? "image/jpeg" : "image/png";
          const inline = await browserInlineImage(bytes, mimeType, MAXIMUM_INLINE_BINARY_BYTES, imageCount);
          assertCurrent();
          await this.#recordScreenshot(pageId, inline.original, mimeType);
          return this.#mixedResult(action, { targetId: pageId, ...inline.metadata,
            ...(input["labels"] !== undefined ? { labels: input["labels"] } : {}) }, [inline.image]);
        });
      }
      case "navigate":
        return this.#unifiedActResult(action, input, {
          type: "navigate",
          url: agentUrl(requiredString(input, "url", 8_192))
        });
      case "console": {
        const pageId = this.#unifiedPageId(input);
        return this.#withPageReadLease(pageId, async (lease) => this.#result(action, {
          messages: (await this.#browser.readConsoleMessages(pageId, lease, {
            ...(input["limit"] === undefined ? {} : { limit: requiredInteger(input, "limit", 1, MAXIMUM_DIAGNOSTIC_READ_LIMIT) }),
            ...(input["filter"] === undefined ? {} : { filter: requiredString(input, "filter", 4_096, true) }),
            ...(input["level"] === undefined ? {} : { level: requiredString(input, "level", 32) }),
            clear: optionalBoolean(input, "clear") ?? true
          })).map(publicConsoleMessage)
        }));
      }
      case "pdf": {
        const pageId = this.#unifiedPageId(input);
        return this.#withLease(async (lease) => {
          const pdf = await this.#browser.capturePdf(pageId, lease);
          const artifact = await this.#artifacts.ingestBytes(pdf, {
            fileName: `${pageId}.pdf`, mimeType: "application/pdf", expiresAt: Date.now() + 24 * 60 * 60_000
          });
          return this.#result(action, { artifact: publicArtifact(artifact), mediaType: "application/pdf" });
        });
      }
      case "upload": {
        const pageId = this.#unifiedPageId(input);
        const artifactIds = requiredStringArray(input, "paths", 16, 512);
        const uploadOwner = this.#uploadOwner(pageId, artifactIds, signal);
        const selector = this.#browser.resolveElementSelector(pageId, unifiedElementTarget(input, "inputRef"));
        const files = [];
        for (const artifactId of artifactIds) {
          signal?.throwIfAborted();
          this.#assertUploadArtifact(artifactId);
          files.push(await this.#artifacts.get(artifactId));
        }
        for (const artifactId of artifactIds) this.#assertUploadArtifact(artifactId);
        const uploaded = await this.#transfers.uploadBatch(files, pageId, selector, uploadOwner);
        this.#assertPageContext(pageId);
        return this.#result(action, { transfers: uploaded.map(publicTransfer) });
      }
      case "dialog": {
        const pageId = this.#unifiedPageId(input);
        const responds = input["accept"] !== undefined;
        return this.#withLease(async (lease) => {
          if (!responds) {
            return this.#result(action, { dialogs: await this.#browser.listDialogs(pageId, lease) });
          }
          await this.#browser.handleDialog(pageId, lease, {
            dialogId: optionalString(input, "dialogId", 256),
            accept: requiredBoolean(input, "accept"),
            promptText: optionalString(input, "promptText", MAXIMUM_ACTION_TEXT_LENGTH)
          });
          return this.#result(action, { handled: true });
        }, () => responds || this.#browser.targetMode !== "sidebar");
      }
      case "act":
        return this.#executeUnifiedAct(input, signal, captureActionDownloads);
      case "requests": {
        const pageId = this.#unifiedPageId(input);
        return this.#withPageReadLease(pageId, async (lease) => this.#result(action, {
          requests: (await this.#browser.readHttpRequestSummaries(pageId, lease, {
            ...(input["limit"] === undefined ? {} : { limit: requiredInteger(input, "limit", 1, MAXIMUM_DIAGNOSTIC_READ_LIMIT) }),
            ...(input["filter"] === undefined ? {} : { filter: requiredString(input, "filter", 4_096, true) }),
            ...(input["clear"] === undefined ? {} : { clear: requiredBoolean(input, "clear") })
          })).map(publicHttpRequestSummary)
        }));
      }
      case "responseBody": {
        const pageId = this.#unifiedPageId(input);
        return this.#withPageReadLease(pageId, async (lease) => this.#result(action, await this.#browser.readResponseBody(
          pageId,
          lease,
          requiredString(input, "url", 4_096),
          input["maxChars"] === undefined ? undefined : requiredInteger(input, "maxChars", 0, 200_000),
          input["timeoutMs"] === undefined ? undefined : requiredInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS),
          signal
        )));
      }
      case "extract": {
        const pageId = this.#unifiedPageId(input);
        const spec = requiredRecord(input, "extract") as unknown as BrowserExtractSpec;
        return this.#withPageReadLease(pageId, async (lease) => {
          const extracted = await this.#browser.extract(
            pageId,
            lease,
            spec,
            input["timeoutMs"] === undefined ? undefined : requiredInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS),
            optionalString(input, "frame", 4_096)
          );
          const advisory = lintBrowserOutput(extracted);
          return this.#result(action, advisory.length > 0 ? { ...extracted, advisory } : extracted);
        });
      }
      case "recipe":
        return this.#runRecipe(input, signal);
      case "siteguide":
        return this.#readSiteGuide(input);
      case "saveRecipe":
        return this.#saveRecipe(input, signal);
      case "recipeHelp": {
        const site = optionalString(input, "site", 256);
        let observations: readonly BrowserExperience[] = [];
        if (site !== undefined && !browserExperienceSite(site)) throw new Error("recipeHelp requires a full site hostname.");
        try { if (site !== undefined) observations = await this.#userKnowledge?.listExperiences?.(site) ?? []; } catch { /* Optional observations cannot block help. */ }
        assertCurrent(); return this.#result(action, { rules: BROWSER_RECIPE_AUTHOR_RULES, observations });
      }
      case "batch":
        return this.#executeBatch(input, signal, directoryPages, captureActionDownloads);
      case "cdp":
        return this.#executeCdp(input, signal);
      case "read":
        return this.#executeRead(input, signal);
    }
  }

  async #attachAfterSnapshot(
    action: BrowserAutomationAction,
    input: Readonly<Record<string, unknown>>,
    primary: BridgeToolCallResult,
    options: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    extensionGuard?: () => void
  ): Promise<BridgeToolCallResult> {
    const payload = primary.structuredContent;
    const data = isRecord(payload?.["data"]) ? payload["data"] : undefined;
    if (isRecord(data?.["barrier"])) return primary;
    const pageId = extractResultTargetId(data)
      ?? optionalString(optionalRecord(input, "request") ?? {}, "targetId", 512)
      ?? optionalString(input, "targetId", 512);
    if (pageId === undefined) return primary;
    const maxChars = options["maxChars"] === undefined
      ? AFTER_SNAPSHOT_DEFAULT_MAX_CHARS
      : requiredInteger(options, "maxChars", 200, 200_000);
    let afterSnapshot: Record<string, unknown>;
    try {
      signal?.throwIfAborted();
      if (extensionGuard) {
        extensionGuard();
        const result = await this.#executeUserBrowser("snapshot", {
          ...options, profile: input["profile"], targetId: pageId, maxChars
        }, 1, signal);
        extensionGuard();
        const payload = result.structuredContent;
        if (result.isError || payload?.["ok"] !== true) {
          afterSnapshot = { ok: false, errorCode: payload?.["errorCode"], message: payload?.["message"] };
        } else {
          const content = payload["data"];
          if (!isRecord(content) || typeof content["snapshot"] !== "string") {
            throw new Error("The browser extension returned an invalid snapshot.");
          }
          afterSnapshot = { ...content, ok: true };
          delete afterSnapshot["stats"];
        }
      } else {
        afterSnapshot = await this.#managedAfterSnapshot(pageId, options, maxChars);
      }
      if (typeof afterSnapshot["snapshot"] === "string") {
        const trimmed = trimSnapshotText(afterSnapshot["snapshot"], maxChars);
        if (trimmed.truncated) {
          afterSnapshot = {
            ...afterSnapshot, snapshot: trimmed.text, truncated: true, originalChars: trimmed.originalChars,
            hint: "Snapshot truncated; narrow selector or call snapshot directly without repeating the completed action."
          };
        }
      }
    } catch (error) {
      afterSnapshot = {
        ok: false,
        errorCode: "BROWSER_RUNTIME_ACTION_FAILED",
        message: error instanceof Error ? error.message : String(error)
      };
    }
    const mergedData = { ...(data ?? {}), afterSnapshot };
    const extraContent = primary.content.filter(item => !(isRecord(item) && item["type"] === "text"));
    const merged = extraContent.length > 0
      ? this.#mixedResult(action, mergedData, extraContent)
      : this.#result(action, mergedData);
    return primary.hostArtifacts === undefined ? merged : { ...merged, hostArtifacts: primary.hostArtifacts };
  }

  async #managedAfterSnapshot(
    pageId: string,
    options: Readonly<Record<string, unknown>>,
    maxChars: number
  ): Promise<Record<string, unknown>> {
    this.#assertPageContext(pageId);
    const { snapshot, loginWall } = await this.#withLease(async lease => {
      const snapshot = await this.#browser.snapshot(pageId, lease, {
        compact: options["compact"] === undefined ? true : requiredBoolean(options, "compact"),
        maxChars,
        ...(options["fullPage"] === undefined ? {} : { fullPage: requiredBoolean(options, "fullPage") }),
        ...(options["selector"] === undefined ? {} : { selector: requiredString(options, "selector", 4_096) }),
        ...(options["interactive"] === undefined ? {} : { interactive: requiredBoolean(options, "interactive") }),
        ...(options["depth"] === undefined ? {} : { depth: requiredInteger(options, "depth", 0, 64) }),
        ...(options["labels"] === undefined ? {} : { labels: requiredBoolean(options, "labels") }),
        ...(options["urls"] === undefined ? {} : { urls: requiredBoolean(options, "urls") }),
        ...(options["timeoutMs"] === undefined ? {} : { timeoutMs: requiredInteger(options, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS) }),
        ...(options["frame"] === undefined ? {} : { frame: requiredString(options, "frame", 4_096) })
      });
      const loginWall = await this.#detectLoginWallWithLease(pageId, snapshot.page.url, lease);
      return { snapshot, loginWall };
    });
    return { ok: true, ...(loginWall === null ? {} : { loginWall }), page: publicPage(snapshot.page), snapshot: snapshot.aria };
  }

  async #executeCdp(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined
  ): Promise<BridgeToolCallResult> {
    const commands = parseCdpCommands(input["commands"]);
    const issue = cdpCommandIssue(commands);
    if (issue !== undefined) throw new Error(issue);
    const pageId = this.#unifiedPageId(input);
    const maxChars = input["maxChars"] === undefined ? undefined : requiredInteger(input, "maxChars", 500, 20_000);
    const timeoutMs = input["timeoutMs"] === undefined ? undefined : requiredInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS);
    const ran = await this.#withPageReadLease(pageId, async lease => {
      signal?.throwIfAborted();
      return this.#browser.runCdpCommands(pageId, lease, commands, {
        ...(maxChars === undefined ? {} : { maxChars }),
        ...(timeoutMs === undefined ? {} : { timeoutMs })
      });
    });
    if (!ran.ok) {
      return browserError("cdp", {
        targetId: ran.targetId,
        results: ran.results,
        message: "A CDP command failed and remaining commands were skipped. Inspect the current page before retrying."
      });
    }
    return this.#result("cdp", { targetId: ran.targetId, results: ran.results });
  }

  async #executeRead(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined
  ): Promise<BridgeToolCallResult> {
    const { addresses, keep, label } = browserReadSource(input, false);
    const selector = optionalString(input, "selector", 4_096);
    const offset = input["offset"] === undefined ? 0 : requiredInteger(input, "offset", 0, 2_000_000);
    const maxChars = input["maxChars"] === undefined
      ? READ_DEFAULT_CHARS
      : Math.max(1, Math.min(requiredInteger(input, "maxChars", 0, 200_000) || READ_DEFAULT_CHARS, READ_MAX_CHARS));
    const timeoutMs = input["timeoutMs"] === undefined ? undefined : requiredInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS);
    const spec = { ...(selector === undefined ? {} : { selector }), offset, maxChars };
    const mode = this.#currentMode();
    const backend = mode === "user-browser" ? this.#userBrowser : undefined;
    if (mode === "user-browser" && !backend) return browserError("read", {
      errorCode: "BROWSER_RUNTIME_NOT_CONFIGURED", message: "The user browser extension is unavailable."
    });
    const extensionGuard = backend ? this.#extensionGuard(signal) : undefined;
    const assertCurrent = () => {
      if (extensionGuard) return extensionGuard();
      signal?.throwIfAborted();
      this.#assertSessionContext();
      if (mode !== this.#currentMode()) throw new Error("The Browser backend changed during a page read.");
    };
    const profile = optionalString(input, "profile", 256);
    const scope = { ...(profile ? { profile } : {}), ...(this.#activeContext?.sessionId ? { taskId: this.#activeContext.sessionId } : {}) };
    const readTab = (pageId: string, opened: boolean) => readBrowserTab({
      spec, opened, signal, timeoutMs,
      read: async (pageText, budget) => {
        assertCurrent();
        if (backend) {
          const outcome = await backend.call({ action: "read", ...scope, targetId: pageId, pageText, timeoutMs: budget }, assertCurrent);
          const text = extensionPageText(outcome, pageText.maxChars ?? READ_DEFAULT_CHARS);
          if (isSecretPage(text.url)) throw new Error("Page reads are paused during private input.");
          return text;
        }
        return this.#withPageReadLease(pageId, lease => this.#browser.readPageText(pageId, lease, pageText, budget));
      },
      ...(!opened || keep ? { login: async (url: string) => {
        assertCurrent();
        return backend ? this.#detectUserBrowserLoginWall(pageId, url, profile, assertCurrent)
          : this.#withLease(lease => this.#detectLoginWallWithLease(pageId, url, lease));
      } } : {})
    });

    const results: BrowserReadPage[] = [];
    if (!addresses.length) {
      const pageId = backend ? requiredString(input, "targetId", 512) : this.#unifiedPageId(input);
      const page = await readTab(pageId, false);
      if (page.ok) {
        this.#previewRead = selector === undefined && input["offset"] === undefined && input["maxChars"] === undefined;
        if (backend) this.#recordExtensionPage(pageId, profile);
      }
      results.push({ targetId: pageId, ...page });
    } else {
      const opened: Array<{ url: string; pageId?: string; failure?: BrowserReadPage }> = [];
      const temporary = keep ? undefined : Symbol("transient browser read");
      try {
        for (const address of addresses) {
          assertCurrent();
          try {
            let pageId: string | undefined;
            if (backend) {
              const tab = await backend.call({ action: "open", ...scope, url: address, label, temporary }, assertCurrent);
              if (!tab.ok) {
                opened.push({ url: address, failure: browserReadFailure(tab) });
                continue;
              }
              if (typeof tab.data?.["targetId"] === "string") pageId = tab.data["targetId"];
            } else {
              await this.#openOwnedPage(address, label, page => {
                pageId = page.id;
                return this.#result("open", { tab: publicPage(page) });
              });
            }
            if (!pageId) throw new Error("The page could not be opened.");
            opened.push({ url: address, pageId });
          } catch (error) {
            opened.push({ url: address, failure: browserReadFailure(error) });
          }
        }
        results.push(...await Promise.all(opened.map(async tab => {
          if (!tab.pageId) return { requested: tab.url, ...(tab.failure ?? browserReadFailure(undefined)) };
          const page = await readTab(tab.pageId, true);
          if (this.#activeContext?.projectRead && page.ok && !projectDocumentationUrl(page.url)) {
            throw new Error("The document redirected outside permitted project documentation.");
          }
          if (backend && keep && page.ok) this.#recordExtensionPage(tab.pageId, profile);
          return { ...(page["url"] === tab.url ? {} : { requested: tab.url }),
            ...(keep ? { targetId: tab.pageId, ...(label ? { label } : {}) } : {}), ...page };
        })));
      } finally {
        if (!keep) {
          for (const [index, { pageId }] of opened.entries()) {
            if (!pageId) continue;
            try {
              if (backend) {
                const closed = await backend.call({ action: "close", ...scope, targetId: pageId, temporary });
                if (!closed.ok) throw new Error(closed.message ?? "The temporary browser tab could not be closed.");
              } else {
                await this.#closeOwnedPage(pageId, () => this.#result("close", { closedTargetId: pageId }));
              }
            } catch (error) {
              const page = results[index];
              if (backend) this.#extensionChecks = undefined;
              if (page) results[index] = { ...page, targetId: pageId, cleanupError: browserReadFailure(error)["message"] };
            }
          }
        }
      }
    }
    assertCurrent();
    const failed = results.filter(page => !page.ok);
    if (failed.length === results.length) {
      const first = failed[0]!;
      return browserError("read", { pages: results, errorCode: first["errorCode"],
        ...(first["error"] ? { data: { error: first["error"], ...(first["reason"] !== undefined ? { reason: first["reason"] } : {}) } } : {}),
        message: results.length === 1 ? first["message"] : "All requested pages could not be read." });
    }
    return this.#result("read", { ...(failed.length ? { failed: failed.length } : {}), pages: results });
  }

  async #executeBatch(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    directoryPages?: ReadonlySet<string>,
    captureActionDownloads = false
  ): Promise<BridgeToolCallResult> {
    const rawSteps = input["steps"];
    if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > BATCH_MAX_STEPS) {
      throw new Error(`batch requires 1 to ${BATCH_MAX_STEPS} step objects.`);
    }
    const steps: Readonly<Record<string, unknown>>[] = [];
    const afterSnapshot = optionalRecord(input, "afterSnapshot");
    const extension = this.#currentMode() === "user-browser";
    const profile = optionalString(input, "profile", 256);
    let knownTab = optionalString(input, "targetId", 512);
    let hasTab = knownTab !== undefined;
    let imageSteps = 0;
    for (const [index, rawStepEntry] of rawSteps.entries()) {
      if (!isRecord(rawStepEntry)) throw new Error(`batch step ${index} must be an object.`);
      let rawStep = normalizeUnifiedBrowserArgs(rawStepEntry);
      if (afterSnapshot !== undefined && index === rawSteps.length - 1) {
        if (rawStep["afterSnapshot"] !== undefined || !supportsAfterSnapshot(String(rawStep["action"]), rawStep)) {
          throw new Error("Batch afterSnapshot requires a last step of open, navigate, act (excluding close), or cdp without its own afterSnapshot. No steps ran.");
        }
        rawStep = { ...rawStep, afterSnapshot };
      }
      const stepAction = requiredEnum(rawStep, "action", unifiedActions);
      try {
        validateBrowserSchema(rawStep, unifiedSchema, "Browser input");
        rejectRenderFields(rawStep);
        if (stepAction === "batch") throw new Error("Nested batch actions are not supported.");
        if (!BATCH_ACTIONS.has(stepAction)) throw new Error(`Action "${stepAction}" is not allowed inside batch.`);
        if (rawStep["target"] !== undefined || rawStep["node"] !== undefined || rawStep["backend"] !== undefined || rawStep["profile"] !== undefined) {
          throw new Error("Cannot override target, node, backend, or profile.");
        }
        validateBrowserActionOptions(stepAction, rawStep);
        if (rawStep["afterSnapshot"] !== undefined && !supportsAfterSnapshot(stepAction, rawStep)) {
          throw new Error(`afterSnapshot is not allowed on action "${stepAction}".`);
        }
        if (stepAction === "snapshot" && rawStep["maxChars"] === undefined) rawStep = { ...rawStep, maxChars: 6000 };
        // Managed snapshots include a PNG. Extension snapshots contain only text.
        if (stepAction === "screenshot" || (stepAction === "snapshot" && !extension)) imageSteps += 1;
        if (stepAction === "cdp") {
          const issue = cdpCommandIssue(parseCdpCommands(rawStep["commands"]));
          if (issue !== undefined) throw new Error(issue);
          if (!hasTab && rawStep["targetId"] === undefined) throw new Error("cdp requires targetId.");
          if (rawStep["maxChars"] !== undefined) requiredInteger(rawStep, "maxChars", 500, 20_000);
        }
        if (stepAction === "read") browserReadSource(rawStep, hasTab);
        if (stepAction === "extract") validateExtractSpec(requiredRecord(rawStep, "extract") as unknown as BrowserExtractSpec);
        if (stepAction === "responseBody") requiredString(rawStep, "url", 4_096);
        if (stepAction === "navigate" || (stepAction === "open" && rawStep["url"] !== undefined)) {
          agentUrl(requiredString(rawStep, "url", 8_192));
        }
        const request = stepAction === "act" ? requiredRecord(rawStep, "request") : undefined;
        const targetId = optionalString(rawStep, "targetId", 512) ?? knownTab;
        if (extension) this.#userBrowser?.assertBatchSupported({
          action: stepAction, ...(profile ? { profile } : {}), ...(targetId ? { targetId } : {}), ...(request ? { request } : {})
        });
        if (stepAction !== "tabs") {
          hasTab = stepAction !== "close" && request?.["kind"] !== "close";
          knownTab = !hasTab || stepAction === "open" ? undefined : optionalString(request ?? {}, "targetId", 512) ?? targetId;
        }
      } catch (error) {
        throw new Error(`Browser batch step ${index}: ${error instanceof Error ? error.message : String(error)}`);
      }
      steps.push(profile === undefined ? rawStep : { ...rawStep, profile });
    }
    if (imageSteps > BATCH_MAX_IMAGES) {
      throw new Error(`batch allows at most ${BATCH_MAX_IMAGES} steps that return images.`);
    }

    const batchEpoch = this.#syncResultEpoch();
    let currentTargetId = optionalString(input, "targetId", 512);
    const done: unknown[] = [];
    const images: McpCallResult["content"][number][] = [];
    const artifacts: BridgeToolArtifactOutput[] = [];
    let failed = false;
    for (const step of steps) {
      signal?.throwIfAborted();
      if (this.#syncResultEpoch() !== batchEpoch) {
        done.push({
          ok: false,
          action: "batch",
          errorCode: "BROWSER_MODE_CHANGED",
          message: "Browser mode or generation changed mid-batch; remaining steps were skipped."
        });
        failed = true;
        break;
      }
      const stepAction = String(step["action"]);
      const stepRequest = optionalRecord(step, "request");
      const usesCurrentTab = BATCH_TAB_ACTIONS.has(stepAction)
        && !(stepAction === "read" && (step["url"] !== undefined || step["pages"] !== undefined));
      const inherits = currentTargetId !== undefined
        && step["targetId"] === undefined
        && stepRequest?.["targetId"] === undefined
        && usesCurrentTab;
      const resolvedStep = inherits ? { ...step, targetId: currentTargetId } : step;
      let ran: BridgeToolCallResult;
      try {
        ran = await this.#executeUnified(resolvedStep, signal, directoryPages, captureActionDownloads, imageSteps);
      } catch (error) {
        done.push({
          ok: false,
          action: stepAction,
          errorCode: "BROWSER_RUNTIME_ACTION_FAILED",
          message: redactModelText(error instanceof Error ? error.message : String(error))
        });
        failed = true;
        break;
      }
      done.push(ran.structuredContent ?? null);
      if (ran.hostArtifacts) artifacts.push(...ran.hostArtifacts);
      for (const block of ran.content) {
        if (isRecord(block) && block["type"] === "image") images.push(block);
      }
      const payload = ran.structuredContent;
      const nextTargetId = extractResultTargetId(isRecord(payload?.["data"]) ? payload["data"] : undefined);
      const closed = stepAction === "close" || (stepAction === "act" && stepRequest?.["kind"] === "close");
      if (!ran.isError && payload?.["ok"] === true) {
        if (closed) currentTargetId = undefined;
        else if (nextTargetId !== undefined) currentTargetId = nextTargetId;
      }
      if (ran.isError || payload?.["ok"] !== true) {
        failed = true;
        break;
      }
    }
    // The bridge accepts eight attachments per result. Each step retains
    // its complete transfer receipts, even when a later step fails.
    const outputs = artifacts.length ? { hostArtifacts: artifacts.slice(0, 8) } : {};
    const summary: Record<string, unknown> = {
      ...(artifacts.length > 8 ? { additionalDownloadCount: artifacts.length - 8 } : {}),
      completed: failed ? done.length - 1 : done.length,
      total: steps.length,
      ...(failed ? {
        failedStep: done.length - 1,
        hint: "Steps after failedStep were not executed. Earlier steps may have taken effect; inspect the current page before continuing."
      } : {}),
      steps: done
    };
    if (failed) {
      const last = done.at(-1);
      const errorCode = isRecord(last) && typeof last["errorCode"] === "string"
        ? last["errorCode"].slice(0, 256) : "BROWSER_RUNTIME_ACTION_FAILED";
      const errorPayload = { ok: false, action: "batch", errorCode, ...summary };
      const text = serializeBrowserPayload(errorPayload);
      const bytes = Buffer.byteLength(text, "utf8");
      const limited = bytes > MAXIMUM_UNIFIED_RESULT_BYTES;
      const receipt = limited ? {
        ...errorPayload, truncated: true, bytes, limit: MAXIMUM_UNIFIED_RESULT_BYTES,
        steps: done.map(compactBatchStep)
      } : errorPayload;
      return {
        isError: true, ...outputs,
        content: [{ type: "text", text: limited ? serializeBrowserPayload(receipt) : text }, ...images],
        structuredContent: receipt
      };
    }
    const result = images.length > 0 ? this.#mixedResult("batch", summary, images) : this.#result("batch", summary);
    return { ...result, ...outputs };
  }

  async #executeUnifiedAct(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    captureActionDownloads: boolean
  ): Promise<BridgeToolCallResult> {
    const request = requiredRecord(input, "request");
    const kind = requiredEnum(request, "kind", actKinds);
    const pageId = request["targetId"] === undefined
      ? this.#unifiedPageId(input)
      : this.#browser.resolvePageId(requiredString(request, "targetId", 512));
    this.#assertPageContext(pageId);
    const target = unifiedElementTarget(request);
    const perform = (action: Parameters<BrowserProvider["act"]>[2]) =>
      this.#withActionDownloads(pageId, signal, captureActionDownloads, async (lease, downloads) => ({
        page: publicPage(await this.#browser.act(pageId, lease, action, ...(downloads ? [downloads] : [])))
      }));
    switch (kind) {
      case "click": {
        const selector = this.#browser.resolveElementSelector(pageId, target);
        const modifiers = optionalModifiers(request, "modifiers");
        const click = {
          type: "click" as const,
          selector,
          ...(request["button"] === undefined ? {} : {
            button: requiredEnum(request, "button", ["left", "middle", "right"] as const)
          }),
          ...(request["doubleClick"] === undefined ? {} : { doubleClick: requiredBoolean(request, "doubleClick") }),
          ...(modifiers === undefined ? {} : { modifiers })
        };
        if (this.#browser.targetMode !== "sidebar") return this.#unifiedActResult("act", { targetId: pageId }, click);
        return this.#withActionDownloads(pageId, signal, captureActionDownloads, async (lease, downloads) => {
          const receipt = await this.#browser.clickWithDialog(pageId, lease, click, signal, downloads?.handler);
          return {
            page: publicPage(receipt.page),
            ...(receipt.downloadsPending === true ? { downloadsPending: true } : {}),
            ...(receipt.dialog === undefined ? {} : { barrier: {
              kind: "page-dialog", dialogId: receipt.dialog.id, dialog: receipt.dialog
            } })
          };
        });
      }
      case "clickCoords":
        return perform({
          type: "clickCoords",
          x: requiredBoundedNumber(request, "x", MAXIMUM_VIEWPORT_EDGE),
          y: requiredBoundedNumber(request, "y", MAXIMUM_VIEWPORT_EDGE),
          button: optionalEnum(request, "button", ["left", "middle", "right"] as const),
          ...(request["doubleClick"] === undefined ? {} : { doubleClick: requiredBoolean(request, "doubleClick") })
        });
      case "type":
        return perform({
          type: "type",
          selector: agentWritableResolvedSelector(this.#browser, pageId, target),
          text: requiredString(request, "text", MAXIMUM_ACTION_TEXT_LENGTH, true),
          ...(request["submit"] === undefined ? {} : { submit: requiredBoolean(request, "submit") }),
          ...(request["slowly"] === undefined ? {} : { slowly: requiredBoolean(request, "slowly") }),
          ...(request["delayMs"] === undefined ? {} : { delayMs: requiredInteger(request, "delayMs", 0, 5_000) })
        });
      case "press": {
        const key = agentKey(request);
        const modifiers = optionalModifiers(request, "modifiers");
        return perform(modifiers === undefined
          ? {
            type: "press",
            key,
            ...(hasElementTarget(target) ? { selector: this.#browser.resolveElementSelector(pageId, target) } : {})
          }
          : {
            type: "hotkey",
            key,
            modifiers,
            ...(hasElementTarget(target) ? { selector: this.#browser.resolveElementSelector(pageId, target) } : {})
          });
      }
      case "hover":
        return this.#unifiedActResult("act", { targetId: pageId }, {
          type: "hover", selector: this.#browser.resolveElementSelector(pageId, target)
        });
      case "drag": {
        const sourceSelector = this.#browser.resolveElementSelector(pageId, {
          ref: requiredString(request, "startRef", 256)
        });
        const targetSelector = this.#browser.resolveElementSelector(pageId, {
          ref: requiredString(request, "endRef", 256)
        });
        return this.#unifiedActResult("act", { targetId: pageId }, { type: "drag", sourceSelector, targetSelector });
      }
      case "select":
        return perform({
          type: "select",
          selector: this.#browser.resolveElementSelector(pageId, target),
          values: requiredStringArray(request, "values", 100, 16_384, true)
        });
      case "fill": {
        const fields = request["fields"];
        if (fields !== undefined) {
          if (!Array.isArray(fields) || fields.length > 128) throw new Error("Browser fill fields are invalid.");
          const pages = [];
          for (const field of fields) {
            signal?.throwIfAborted();
            if (typeof field !== "object" || field === null || Array.isArray(field)) throw new Error("Browser fill field is invalid.");
            const record = field as Readonly<Record<string, unknown>>;
            const selector = agentWritableResolvedSelector(this.#browser, pageId, unifiedElementTarget(record));
            const text = requiredString(record, "text", MAXIMUM_ACTION_TEXT_LENGTH, true);
            const result = await this.#unifiedActResult("act", { targetId: pageId }, {
              type: "fill", selector, text
            });
            pages.push(result.structuredContent);
          }
          return this.#result("act", { kind, fields: pages.length, page: publicPage((await this.#listVisiblePages()).find((page) => page.id === pageId) ?? invalidPage()) });
        }
        return perform({
          type: "fill",
          selector: agentWritableResolvedSelector(this.#browser, pageId, target),
          text: requiredString(request, "text", MAXIMUM_ACTION_TEXT_LENGTH, true),
          ...(request["submit"] === undefined ? {} : { submit: requiredBoolean(request, "submit") })
        });
      }
      case "resize":
        return this.#unifiedActResult("act", { targetId: pageId }, {
          type: "resize",
          width: requiredInteger(request, "width", 1, MAXIMUM_VIEWPORT_EDGE),
          height: requiredInteger(request, "height", 1, MAXIMUM_VIEWPORT_EDGE)
        });
      case "wait": {
        const epoch = this.#syncResultEpoch();
        const current = () => {
          signal?.throwIfAborted();
          this.#assertPageContext(pageId);
          if (this.#syncResultEpoch() !== epoch) throw new Error("The Browser source changed during the wait.");
        };
        const fn = request["fn"] === undefined ? undefined
          : validateBrowserEvaluateSource(requiredString(request, "fn", 64 * 1024));
        const timeoutMs = request["timeoutMs"] === undefined ? undefined
          : requiredInteger(request, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS);
        const conditions = {
          ...(request["timeMs"] === undefined ? {} : { milliseconds: requiredInteger(request, "timeMs", 0, MAXIMUM_WAIT_MILLISECONDS) }),
          ...(request["selector"] === undefined ? {} : { selector: requiredString(request, "selector", 4_096) }),
          ...(request["url"] === undefined ? {} : { url: requiredString(request, "url", 8_192) }),
          ...(request["text"] === undefined ? {} : { text: requiredString(request, "text", MAXIMUM_ACTION_TEXT_LENGTH) }),
          ...(request["textGone"] === undefined ? {} : { textGone: requiredString(request, "textGone", MAXIMUM_ACTION_TEXT_LENGTH) }),
          ...(request["loadState"] === undefined ? {} : {
            loadState: requiredEnum(request, "loadState", ["load", "domcontentloaded", "networkidle"] as const)
          })
        };
        if (Object.keys(conditions).length > 0) {
          const result = await this.#withPageReadLease(pageId, async lease => this.#result("act", {
            page: publicPage(await this.#browser.act(pageId, lease, {
              type: "wait", ...conditions, ...(timeoutMs === undefined ? {} : { timeoutMs })
            }))
          }));
          current();
          if (fn === undefined) return result;
        } else if (fn === undefined) throw new Error("Browser wait requires at least one condition.");
        const deadline = Date.now() + (timeoutMs ?? 10_000);
        do {
          current();
          const ready = await this.#withPageReadLease(pageId, lease => this.#browser.evaluatePage(
            pageId, lease, fn, Math.max(1, Math.min(2_000, deadline - Date.now()))
          ));
          current();
          if (ready) return this.#result("act", { kind, ready: true });
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await delay(Math.min(100, remaining), signal);
        } while (Date.now() < deadline);
        throw new Error("Browser wait predicate timed out.");
      }
      case "scroll": {
        const timeout = optionalInteger(request, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS) ?? optionalInteger(input, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS);
        const result = await this.#withPageReadLease(pageId, lease => this.#browser.scrollPage(pageId, lease, request, timeout));
        return this.#result("act", { targetId: pageId, kind, ...result });
      }
      case "evaluate": {
        return this.#withActionDownloads(pageId, signal, captureActionDownloads, async (lease, downloads) => {
          await this.#assertPageReadable(pageId);
          const result = await this.#browser.evaluatePage(pageId, lease, requiredString(request, "fn", 64 * 1024),
            request["timeoutMs"] === undefined ? undefined : requiredInteger(request, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS),
            ...(downloads ? [downloads] : []));
          await this.#assertPageReadable(pageId);
          const advisory = lintBrowserOutput(result);
          return { kind, result, ...(advisory.length > 0 ? { advisory } : {}) };
        });
      }
      case "saveResource": {
        return this.#withPageReadLease(pageId, async (lease) => {
          const resource = await this.#browser.captureResource(pageId, lease, requiredString(request, "url", 8_192), undefined, signal);
          const assertCurrent = () => {
            signal?.throwIfAborted();
            this.#assertSessionContext();
            this.#assertPageContext(pageId);
            resource.assertCurrent();
          };
          const artifact = await this.#artifacts.ingestBytes(resource.bytes, {
            fileName: resource.fileName, mimeType: resource.mediaType, expiresAt: Date.now() + 24 * 60 * 60_000, assertCurrent
          });
          assertCurrent();
          return this.#result("act", { kind, url: resource.url, artifact: publicArtifact(artifact) });
        });
      }
      case "close":
        return this.#closeOwnedPage(pageId, () => this.#result("act", { kind, closedTargetId: pageId }));
    }
  }

  async #executeRemote(
    action: BrowserAutomationAction,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined
  ): Promise<McpCallResult> {
    const nodeId = requiredString(input, "node", 512);
    const route = await this.#remoteNodes?.resolve(nodeId);
    if (route === undefined || route.id !== nodeId || !route.available) {
      throw new Error("Requested remote Browser node is unavailable.");
    }
    if (!Number.isSafeInteger(route.generation) || route.generation < 1) {
      throw new Error("Remote Browser node generation is invalid.");
    }
    const generation = route.generation;
    if (!route.capabilities.has(`action:${action}`)) {
      throw new Error(`Remote Browser node does not advertise action:${action}.`);
    }
    const actKind = validateRemoteBrowserInput(action, input);
    const context = this.#activeContext;
    if (context !== undefined && action === "stop") {
      throw new Error("A Session-scoped call cannot stop a shared remote Browser node.");
    }
    if (nodeId === this.#localNodeId) {
      // This bridge already owns the queue and the original Session authority.
      signal?.throwIfAborted(); this.#assertSessionContext();
      const result = await this.#executeUnified(copyRemoteArguments(input), signal);
      this.#assertRemoteRoute(route, generation);
      return result;
    }
    this.#remoteResultActive = true;
    const recipeId = action === "recipe" || action === "saveRecipe"
      ? isRecord(input["recipeDraft"]) ? validateRecipe(input["recipeDraft"]).id : requiredString(input, "recipeId", 256) : undefined;
    const recipeKey = recipeId === undefined ? undefined : JSON.stringify([nodeId, recipeId]);
    const recipeEpoch = JSON.stringify([nodeId, generation, this.#syncResultEpoch()]);
    const recipeTask = recipeKey === undefined ? undefined : this.#recipeTask();
    if (action === "recipe" && recipeKey !== undefined) {
      if (recipeTask!.remoteVerified.size >= 256 && !recipeTask!.remoteVerified.has(recipeKey)) throw new Error("Too many pending remote recipe validations in this task.");
      recipeTask!.remoteVerified.delete(recipeKey);
    }
    if (action === "saveRecipe" && input["deferValidation"] !== true) {
      const draft = validateRecipe(requiredRecord(input, "recipeDraft")), proof = recipeTask!.remoteVerified.get(recipeKey!);
      const digest = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
      if (!proof || proof.epoch !== recipeEpoch || proof.site !== requiredString(input, "site", 256) || proof.digest !== digest) {
        throw new Error("Validate the unchanged remote recipeDraft in this task before saving it.");
      }
    }
    if (actKind !== undefined && !route.capabilities.has(`act:${actKind}`)) {
      throw new Error(`Remote Browser node does not advertise act:${actKind}.`);
    }
    if (containsSemanticQuery(input) && !route.capabilities.has("semantic-query")) {
      throw new Error("Remote Browser node does not advertise semantic-query.");
    }
    if (action === "upload" && !route.capabilities.has("artifact-upload")) {
      throw new Error("Remote Browser node does not advertise artifact-upload.");
    }
    const remoteProviderId = remoteBrowserAuthorityId(nodeId);
    const pageId = context === undefined ? undefined : scopedRemotePageId(action, input);
    if (pageId !== undefined) this.#assertRemotePageContext(remoteProviderId, pageId, generation);

    if (context !== undefined && action === "open") {
      if (this.#state === undefined) throw new Error("Browser product authority is unavailable.");
      const authority = this.#bridgeEffectAuthority(remoteProviderId, generation);
      const claim = this.#state.claimBrowserPageOpen<McpCallResult>(authority);
      if (claim.replayed) {
        if (claim.value === undefined) throw new Error("Browser page effect replay is incomplete.");
        return claim.value;
      }
      try {
        const result = await route.call({ action, arguments: copyRemoteArguments(input) }, signal);
        this.#assertRemoteRoute(route, generation);
        if (!result.ok) throw remoteBrowserFailure();
        if (result.binary !== undefined) throw new Error("Remote Browser open returned an unexpected binary result.");
        this.#assertSessionContext();
        const page = remoteOpenedPage(result.data);
        const value = await this.#remoteResult(action, nodeId, generation, route, result, result.data);
        return this.#state.completeBrowserPageOpen(claim, authority, {
          browserProviderId: remoteProviderId,
          pageId: page.id,
          generation,
          sessionId: context.sessionId,
          targetId: context.targetId,
          bindingGeneration: context.generation,
          url: validateTakeoverNavigationUrl(page.url),
          title: page.title,
          updatedAt: Date.now()
        }, value);
      } catch (error) {
        try { this.#state.failBrowserPageOpen(claim); } catch { /* Preserve the original bounded failure. */ }
        throw error;
      }
    }

    const directory = context !== undefined && (action === "tabs" || action === "status") ? {
      proof: randomUUID(), pageIds: this.#ownedRemotePages(remoteProviderId, generation).map(page => page.pageId)
    } satisfies RemoteBrowserDirectoryScope : undefined;
    const arguments_ = copyRemoteArguments(input);
    const assertUploadArtifact = (id: string) => {
      signal?.throwIfAborted();
      if (!context || this.#activeContext !== context) throw new Error("Remote Browser upload authority is unavailable.");
      this.#assertUploadArtifact(id);
    };
    if (action === "upload") for (const id of requiredStringArray(arguments_, "paths", 16, 512)) assertUploadArtifact(id);
    const result = await route.call({ action, arguments: directory === undefined ? arguments_ : { ...arguments_, directoryScope: directory },
      ...(action === "upload" ? { assertUploadArtifact } : {}) }, signal);
    this.#assertRemoteRoute(route, generation);
    signal?.throwIfAborted(); this.#assertSessionContext();
    if (context !== undefined) {
      this.#assertSessionContext();
      if (pageId !== undefined) {
        this.#assertRemotePageContext(remoteProviderId, pageId, generation);
        if (result.ok && (action === "close" || remoteActClosesPage(action, input))) {
          this.#state?.closeHumanPage(remoteProviderId, pageId, generation);
        }
      }
    }
    if (result.ok && recipeKey !== undefined) {
      if (action === "saveRecipe") recipeTask!.remoteVerified.delete(recipeKey);
      const verification = isRecord(result.data) ? result.data["verification"] : undefined;
      if (action === "recipe" && isRecord(verification) && verification["id"] === recipeId && browserExperienceSite(verification["site"])
        && typeof verification["digest"] === "string" && /^[a-f0-9]{64}$/u.test(verification["digest"])
        && JSON.stringify([nodeId, generation, this.#syncResultEpoch()]) === recipeEpoch) {
        recipeTask!.remoteVerified.set(recipeKey, { site: verification["site"], digest: verification["digest"], epoch: recipeEpoch });
      }
    }
    const projected = context === undefined || !result.ok
      ? result.data
      : this.#projectRemoteOwnedData(action, result.data, remoteProviderId, generation, directory);
    return this.#remoteResult(action, nodeId, generation, route, result, projected);
  }

  #assertRemoteRoute(
    route: BrowserRemoteNodeRoute,
    generation: number
  ): void {
    if (!route.available || route.generation !== generation) {
      throw new Error("Remote Browser node was fenced during the action.");
    }
  }

  #assertRemotePageContext(
    browserProviderId: string,
    pageId: string,
    browserGeneration: number
  ): RecoverableBrowserPageRecord {
    const context = this.#activeContext;
    if (context === undefined || this.#state === undefined) {
      throw new Error("Remote Browser page authority is unavailable.");
    }
    return this.#state.assertPageAuthority({
      browserProviderId,
      pageId,
      browserGeneration,
      sessionId: context.sessionId,
      targetId: context.targetId,
      bindingGeneration: context.generation
    });
  }

  #projectRemoteOwnedData(
    action: BrowserAutomationAction,
    data: unknown,
    browserProviderId: string,
    browserGeneration: number,
    scope?: RemoteBrowserDirectoryScope
  ): unknown {
    const listKey = action === "tabs" ? "tabs" : action === "status" ? "pages" : undefined;
    if (listKey !== undefined) {
      const verified = scope !== undefined && isRecord(data) && data["directoryProof"] === scope.proof;
      const directory = verified && isRecord(data) ? data["directory"] : data;
      if (!isRecord(directory)) throw new Error("Remote Browser page directory could not be verified.");
      const candidates = directory[listKey];
      if (!Array.isArray(candidates)) {
        if (!verified || scope === undefined) throw new Error("Remote Browser page directory could not be verified.");
        for (const id of scope.pageIds) this.#assertRemotePageContext(browserProviderId, id, browserGeneration);
        return directory;
      }
      const visible = candidates.filter((candidate) => {
        if (!isRecord(candidate) || typeof candidate["id"] !== "string") return false;
        try {
          this.#assertRemotePageContext(browserProviderId, candidate["id"], browserGeneration);
          return true;
        } catch {
          return false;
        }
      });
      return action === "tabs" ? { tabs: visible } : { running: directory["running"], generation: directory["generation"],
        target: directory["target"], proxy: directory["proxy"], pages: visible };
    }
    if (action === "doctor" && isRecord(data)) {
      return { ...data, pageCount: this.#ownedRemotePages(browserProviderId, browserGeneration).length };
    }
    return data;
  }

  #ownedRemotePages(browserProviderId: string, browserGeneration: number): readonly RecoverableBrowserPageRecord[] {
    const context = this.#activeContext;
    if (context === undefined || this.#state === undefined) return [];
    return this.#state.recoverablePages(browserProviderId, new Set()).filter((page) =>
      page.generation === browserGeneration &&
      page.sessionId === context.sessionId &&
      page.targetId === context.targetId &&
      page.bindingGeneration === context.generation
    );
  }

  async #remoteResult(
    action: BrowserAutomationAction,
    nodeId: string,
    generation: number,
    route: BrowserRemoteNodeRoute,
    result: BrowserRemoteAutomationResult,
    data: unknown
  ): Promise<McpCallResult> {
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const routeRead = (record: Record<string, unknown>) => {
        const full = record["fullResult"];
        if (!isRecord(full) || !isRecord(full["read"])) return record;
        return { ...record, fullResult: { ...full, read: { ...full["read"], target: "node", node: nodeId } } };
      };
      const record = routeRead(data as Record<string, unknown>);
      data = action === "read" && Array.isArray(record["pages"])
        ? { ...record, pages: record["pages"].map(page => isRecord(page) ? routeRead(page) : page) } : record;
    }
    if (!result.ok) {
      return browserError(action, {
        node: nodeId,
        generation,
        errorCode: safeRemoteLabel(result.errorCode, "REMOTE_BROWSER_ACTION_FAILED"),
        message: redactModelText(result.message ?? "Remote Browser action failed.")
      });
    }
    if (result.binary === undefined) {
      if (action === "screenshot") throw new BrowserScreenshotError("BROWSER_SCREENSHOT_INVALID");
      return this.#result(action, { node: nodeId, generation, result: data });
    }
    if (!route.capabilities.has("binary-result")) {
      throw new Error("Remote Browser node returned binary data without advertising binary-result.");
    }
    if (action === "screenshot" || result.binary.mediaType === "image/png" || result.binary.mediaType === "image/jpeg") {
      const inline = await browserInlineImage(result.binary.bytes, result.binary.mediaType, MAXIMUM_INLINE_BINARY_BYTES);
      const metadata = action === "screenshot" ? screenshotMetadata(isRecord(data) ? data : {}) : data;
      const original = action === "screenshot" && isRecord(data) ? data["originalBytes"] : undefined;
      const reported = typeof original === "number" && Number.isSafeInteger(original) && original > inline.original.byteLength
        && original <= MAX_EXTENSION_SCREENSHOT_BYTES ? { originalBytes: original } : {};
      return this.#mixedResult(action, { node: nodeId, generation, result: metadata, ...inline.metadata, ...reported }, [inline.image]);
    }
    const bytes = boundedInlineBytes(result.binary.bytes, "Remote Browser binary result");
    const artifact = await this.#artifacts.ingestBytes(bytes, {
      fileName: sanitizeRemoteFileName(result.binary.fileName, result.binary.mediaType),
      mimeType: result.binary.mediaType,
      expiresAt: Date.now() + 24 * 60 * 60_000
    });
    return this.#result(action, {
      node: nodeId,
      generation,
      result: data,
      artifact: publicArtifact(artifact)
    });
  }

  async #withActionDownloads(
    pageId: string, signal: AbortSignal | undefined, captureActionDownloads: boolean,
    run: (lease: BrowserLease, observer?: BrowserActionDownloads) => Promise<Record<string, unknown>>
  ): Promise<BridgeToolCallResult> {
    const pageAuthority = this.#assertPageContext(pageId);
    const state = this.#state;
    const context = this.#activeContext;
    const inputQueue = context?.inputQueueItem;
    const assertInvocation = context?.assertCurrent;
    const collect = captureActionDownloads && this.#browser.targetMode === "sidebar" && state !== undefined && pageAuthority !== undefined
      && context?.localProductScope === true && inputQueue !== undefined && assertInvocation !== undefined
      && !isSecretPage(pageAuthority.url) && state.supportsActionDownloads(context.sessionId);
    const transferIds: string[] = [];
    const guards: (() => void)[] = [];
    const assertDownloads = () => {
      signal?.throwIfAborted();
      assertInvocation?.();
      if (this.#activeContext !== context) throw new Error("The originating Browser download scope was retired.");
      for (const guard of guards) guard();
    };
    const rememberDownload = (transfer: BrowserTransfer, guard: () => void) => {
      const blob = transfer.blob;
      if (transfer.state === BrowserTransferState.COMPLETED && blob !== undefined
        && blob.byteSize > 0n && blob.byteSize <= BigInt(this.#artifacts.maximumBlobBytes)
        && Buffer.byteLength(blob.fileName, "utf8") <= 512 && !/[\u0000-\u001f\u007f]/u.test(blob.fileName)) {
        transferIds.push(transfer.browserTransferId);
        guards.push(guard);
      }
    };
    let pending = false;
    const { data, downloads } = await this.#withLease(async lease => {
      const observer: BrowserActionDownloads | undefined = collect ? {
        signal,
        handler: async source => {
          assertDownloads();
          source.assertCurrent();
          return this.#transfers.onDownload(source, transfer => rememberDownload(transfer, source.assertCurrent));
        },
        onPending: () => { pending = true; }
      } : undefined;
      const data = await run(lease, observer);
      if (!collect || !transferIds.length || data["barrier"] !== undefined) return { data, downloads: [] };
      await this.#assertPageReadable(pageId, true);
      assertDownloads();
      const downloads = state.attachActionDownloads({
        browserProviderId: this.#browser.id,
        pageId,
        browserGeneration: lease.generation,
        sessionId: context.sessionId,
        targetId: context.targetId,
        bindingGeneration: context.generation
      }, inputQueue, transferIds, () => {
        assertDownloads();
        if (this.#browser.generation !== lease.generation) {
          throw new Error("The originating Browser download scope was retired.");
        }
      });
      return { data, downloads };
    }, result => result.data["barrier"] === undefined);
    const result = this.#result("act", {
      ...data,
      ...(pending ? { downloadsPending: true } : {}),
      ...(downloads.length === 0 ? {} : { downloads: downloads.map(({ transferId, blob }) => ({
        transferId, state: "completed", ...blob
      })) })
    });
    return downloads.length === 0 ? result : { ...result, hostArtifacts: downloads.map(({ blob }) => ({
      blob, label: blob.fileName ?? "Browser download"
    })) };
  }

  async #unifiedActResult(
    action: string,
    input: Readonly<Record<string, unknown>>,
    browserAction: Parameters<BrowserProvider["act"]>[2]
  ): Promise<McpCallResult> {
    const pageId = this.#unifiedPageId(input);
    return this.#withLease(async (lease) => this.#result(action, {
      page: publicPage(await this.#browser.act(pageId, lease, browserAction))
    }));
  }

  #unifiedPageId(input: Readonly<Record<string, unknown>>): string {
    const pageId = this.#browser.resolvePageId(optionalString(input, "targetId", 512), optionalString(input, "label", 256));
    this.#assertPageContext(pageId);
    return pageId;
  }

  #recipeTask(): BrowserRecipeTaskState {
    const key = this.#resultOwner(), current = this.#activeContext;
    let state = this.#recipeTasks.get(key);
    if (!state) {
      for (const [previousKey, previous] of this.#recipeTasks) {
        const owner = previous.owner;
        if (owner && current && owner.sessionId === current.sessionId && owner.targetId === current.targetId
            && (owner.generation < current.generation || (owner.generation === current.generation
              && (owner.providerGeneration ?? 0) < (current.providerGeneration ?? 0)))) this.#recipeTasks.delete(previousKey);
      }
      if (this.#recipeTasks.size >= 512) {
        const entries = [...this.#recipeTasks];
        // Learned hints can be rebuilt. A live owner's uncertain action keeps its retry fence.
        const oldest = entries.find(([, task]) => task.failed.size === 0 && task.repairs.size === 0)
          ?? entries.find(([, task]) => task.owner && this.#isRecipeSessionRetired?.(task.owner.sessionId));
        if (oldest === undefined) throw new Error("Browser recipe learning is at capacity for active tasks.");
        this.#recipeTasks.delete(oldest[0]);
      }
      state = { verified: new Map(), remoteVerified: new Map(), failed: new Set(), repairs: new Set(), recorder: new BrowserExperienceRecorder(), hints: new Set(), discovered: new Map(),
        ...(current === undefined ? {} : { owner: { sessionId: current.sessionId, targetId: current.targetId, generation: current.generation,
          ...(current.providerGeneration === undefined ? {} : { providerGeneration: current.providerGeneration }) } }) };
    } else {
      this.#recipeTasks.delete(key);
    }
    this.#recipeTasks.set(key, state);
    return state;
  }

  #refreshKnowledge(initial = false): void {
    const layer = this.#userKnowledge;
    if (!initial && (layer?.catalogVersion === undefined || layer.catalogVersion === this.#knowledgeVersion)) return;
    const recipes = new Map(this.#builtin.recipes), guides = new Map(this.#builtin.guides);
    const recipeIds = new Set<string>(), guideIds = new Set<string>();
    for (const raw of layer?.recipes ?? []) {
      if (!isRecord(raw)) throw new Error("User Browser recipe is invalid.");
      const value = validateRecipe(raw); validateUserRecipeSafety(value); recipes.set(value.id, value); recipeIds.add(value.id);
    }
    for (const raw of layer?.siteGuides ?? []) {
      if (!isRecord(raw)) throw new Error("User Browser site guide is invalid.");
      const value = validateSiteGuide(raw); guides.set(value.site, value); guideIds.add(value.site);
    }
    this.#recipes.clear(); for (const [id, value] of recipes) this.#recipes.set(id, value);
    this.#siteGuides.clear(); for (const [site, value] of guides) this.#siteGuides.set(site, value);
    this.#userRecipeIds.clear(); for (const id of recipeIds) this.#userRecipeIds.add(id);
    this.#userSiteGuideIds.clear(); for (const site of guideIds) this.#userSiteGuideIds.add(site);
    this.#knowledgeVersion = layer?.catalogVersion;
  }

  async #observeBrowserFlow(name: string, input: Readonly<Record<string, unknown>>, result: BridgeToolCallResult, signal?: AbortSignal): Promise<BridgeToolCallResult> {
    try {
      const args = name === "browser" ? input : name === "call_tool" && input["name"] === "browser" ? optionalRecord(input, "args") : undefined;
      if (!args || args["target"] === "node" && args["node"] !== this.#localNodeId) return result;
      const action = args["action"], request = optionalRecord(args, "request");
      if (action === "stop") { this.#recipeTasks.clear(); return result; }
      if (!["open", "navigate", "close", "act", "extract", "recipe"].includes(String(action))) return result;
      const epoch = this.#syncResultEpoch(), state = this.#recipeTask();
      if (action === "recipe") { state.recorder.clear(); return result; }
      const payload = result.structuredContent, data = isRecord(payload?.["data"]) ? payload["data"] : undefined;
      const barrier = data?.["barrier"];
      if (isRecord(barrier) && barrier["kind"] === "page-dialog") return result;
      const page = isRecord(data?.["page"]) ? data["page"] : isRecord(data?.["tab"]) ? data["tab"] : undefined;
      const pageId = typeof page?.["id"] === "string" ? page["id"] : typeof data?.["targetId"] === "string" ? data["targetId"]
        : typeof args["targetId"] === "string" ? args["targetId"]
        : typeof request?.["targetId"] === "string" ? request["targetId"] : this.#activePageIds.size === 1 ? [...this.#activePageIds][0] : undefined;
      if (pageId === undefined) return result;
      const extension = this.#extensionRecipeTarget({ ...args, targetId: pageId });
      const profile = extension?.profile ?? this.#currentMode(), key = JSON.stringify([profile, pageId]);
      const inner = data?.["result"];
      if (result.isError || payload?.["ok"] !== true || action === "extract" && isRecord(inner) && inner["ok"] === false
        || action === "close" || request?.["kind"] === "close") { state.recorder.clear(key); return result; }
      const assertCurrent = () => {
        signal?.throwIfAborted(); this.#assertSessionContext();
        if (extension) extension.assertCurrent();
        else this.#assertPageContext(pageId);
        if (this.#syncResultEpoch() !== epoch) throw new Error("Browser learning source retired.");
      };
      if (extension) {
        if (!this.#userBrowser?.capturePageReader(pageId, extension.clientId)) { state.recorder.clear(key); return result; }
      } else await this.#assertPageReadable(pageId, true);
      assertCurrent();
      let extras: Record<string, unknown> | undefined;
      if (action === "open" || action === "navigate") {
        const url = typeof page?.["url"] === "string" ? page["url"] : typeof data?.["url"] === "string" ? data["url"] : optionalString(args, "url", 8_192);
        if (url === undefined) return result;
        state.recorder.start(key, url);
        const site = new URL(url).hostname, intent = args["intent"] === undefined ? "" : requiredString(args, "intent", 4_096, true);
        const hintKey = JSON.stringify([site, profile, intent]), version = String(this.#userKnowledge?.catalogVersion ?? "");
        if (state.discovered.get(hintKey) !== version) {
          if (state.discovered.size >= 64) state.discovered.delete(state.discovered.keys().next().value!);
          state.discovered.set(hintKey, version);
          const recipes = this.#recipeSuggestions(site, intent, extension);
          if (recipes.length) extras = { recipeSuggestions: recipes.map(recipe => ({ ...recipeSummary(recipe, recipe.id),
            access: recipe.access ?? "unspecified", state: recipe.validation?.state ?? "active", provenance: this.#recipeProvenance(recipe.id) })) };
        }
      } else {
        const kind = action === "extract" ? "extract" : request?.["kind"];
        if (BROWSER_EXPERIENCE_ACTIONS.includes(kind as BrowserExperienceAction)) {
          const observation = state.recorder.step(key, kind as BrowserExperienceAction);
          if (observation && !(isRecord(inner) && inner["ok"] === false) && this.#userKnowledge?.recordExperience) {
            const saved = await this.#userKnowledge.recordExperience(observation, assertCurrent); assertCurrent();
            const hint = JSON.stringify([saved.site, saved.actions]);
            if (saved.observations >= 2 && !state.hints.has(hint)) {
              if (state.hints.size >= 64) state.hints.delete(state.hints.values().next().value!);
              state.hints.add(hint); extras = { learningOpportunity: { site: saved.site, observations: saved.observations,
                hint: "This action shape has repeated; it does not prove the same business intent. Use recipeHelp and the successful steps from this task if a reusable flow would help. Occasional work needs no recipe." } };
            }
          }
        }
      }
      if (extras && data && typeof action === "string") return {
        ...result,
        ...this.#mixedResult(action, { ...data, ...extras }, result.content.filter(item => !isRecord(item) || item["type"] !== "text"))
      };
    } catch { this.#recipeTasks.get(this.#resultOwner())?.recorder.clear(); /* Advisory learning never changes a completed action's outcome. */ }
    return result;
  }

  #extensionRecipeTarget(input: Readonly<Record<string, unknown>>, fallbackId?: string): UserBrowserRecipeTarget | undefined {
    if (this.#currentMode() !== "user-browser") return;
    if (!this.#userBrowser) throw new Error("The Browser extension is not available.");
    return this.#userBrowser.bindRecipeTarget(optionalString(input, "targetId", 512) ?? fallbackId, optionalString(input, "profile", 256));
  }

  #recipeSuggestions(site: string, intent: string, extension?: UserBrowserRecipeTarget) {
    return suggestBrowserRecipes([...this.#recipes.values()].filter(recipe => !extensionRecipeUnsupported(recipe, extension)),
      site, intent, extension?.profile ?? this.#currentMode());
  }

  async #runRecipe(input: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined): Promise<McpCallResult> {
    const draft = optionalRecord(input, "recipeDraft"), requestedId = optionalString(input, "recipeId", 256);
    const recipe = draft === undefined ? this.#recipes.get(requiredString(input, "recipeId", 256)) : validateRecipe(draft);
    if (recipe === undefined) throw new Error(`Unknown browser recipe '${requestedId}'.`);
    const id = recipe.id;
    if (requestedId !== undefined && requestedId !== recipe.id) throw new Error("recipeId must match recipeDraft.id.");
    const epoch = this.#syncResultEpoch(), task = this.#recipeTask();
    task.recorder.clear();
    const persisted = this.#recipes.get(recipe.id), verifying = draft !== undefined || recipe.validation?.state === "candidate";
    const site = draft === undefined ? recipe.validation?.site : requiredString(input, "site", 256);
    const { validation: _validation, ...authored } = recipe;
    if (draft !== undefined && draft["validation"] !== undefined) throw new Error("Recipe validation is owned by the host.");
    if (verifying) validateRecipeDraft(authored, site);
    if (draft === undefined && recipe.validation?.state === "candidate") {
      const issue = deferredBrowserRecipeIssue(recipe); if (issue) throw new Error(issue);
    }
    if (draft !== undefined && persisted?.validation && persisted.validation.site !== site) throw new Error("A revised recipe must retain its original site.");
    const suspended = task.failed.has(recipe.id) || persisted?.validation?.state === "suspended";
    if (draft === undefined && suspended) return browserError("recipe", { recipe: recipe.id, message: "This recipe is suspended. Observe the current page and explicitly validate a corrected draft; never replay an uncertain write." });
    if (draft !== undefined && task.repairs.has(recipe.id)) return browserError("recipe", { recipe: recipe.id, message: "This task has used its one repair validation for this recipe. Continue with ordinary Browser actions." });
    if (verifying && task.verified.size >= 256 && !task.verified.has(recipe.id)) return browserError("recipe", { recipe: recipe.id, failureKind: "input", message: "Too many pending recipe validations in this task." });
    task.verified.delete(recipe.id);
    const expectedRecipe = this.#userKnowledge?.recipes?.find(raw => isRecord(raw) && raw["id"] === recipe.id);
    const expectedContent = expectedRecipe === undefined ? null : JSON.stringify(expectedRecipe);
    const vars: Record<string, unknown> = { ...(optionalRecord(input, "inputs") ?? {}) };
    const extraAdapter = draft === undefined ? EXTRA_PUBLIC_BROWSER_ADAPTERS.find(adapter => adapter.recipe === recipe) : undefined;
    if (draft === undefined && (recipe === ARXIV_ADAPTER_RECIPE || recipe === STACK_OVERFLOW_ADAPTER_RECIPE || extraAdapter !== undefined)) {
      let started = false;
      try {
        const arxiv = recipe === ARXIV_ADAPTER_RECIPE;
        const request = extraAdapter !== undefined
          ? extraAdapter.prepare(vars)
          : arxiv ? prepareArxivSearch(vars) : prepareStackOverflowSearch(vars);
        const assertCurrent = () => {
          signal?.throwIfAborted();
          this.#assertSessionContext();
          if (epoch !== this.#syncResultEpoch()) throw new Error("The Browser source changed.");
        };
        assertCurrent();
        started = true;
        const output = extraAdapter !== undefined
          ? await extraAdapter.execute(request, this.#adapterFetch, signal)
          : arxiv
            ? await executeArxivSearch(request, this.#adapterFetch, signal)
            : await this.#stackOverflowSearch.execute(request, this.#adapterFetch, signal);
        assertCurrent();
        const advisory = lintBrowserOutput(output);
        return this.#result("recipe", {
          recipe: id,
          provenance: "builtin",
          steps: [{ action: "adapter", ok: true }],
          output,
          ...(advisory.length > 0 ? { advisory } : {})
        });
      } catch (error) {
        signal?.throwIfAborted();
        return browserError("recipe", { recipe: id, steps: started ? [{ action: "adapter", ok: false }] : [],
          failureKind: started ? "action" : "input", ...(started ? { failedStep: 0, failedAction: "adapter" } : {}),
          message: error instanceof Error ? error.message : "The public search failed." });
      }
    }
    let extension = this.#extensionRecipeTarget(input);
    const profile = extension?.profile ?? this.#currentMode();
    if (persisted?.validation?.profile !== undefined && persisted.validation.profile !== profile) throw new Error("This recipe belongs to another Browser profile.");
    if (extensionRecipeUnsupported(recipe, extension)) {
      return browserError("recipe", { recipe: id, steps: [], failureKind: "input",
        message: "Update the selected browser extension before using this recipe's page script or network steps." });
    }
    const assertCurrent = () => {
      signal?.throwIfAborted(); this.#assertSessionContext();
      if (epoch !== this.#syncResultEpoch()) throw new Error("The Browser source changed during this recipe.");
      extension?.assertCurrent();
    };
    for (const [name, spec] of Object.entries(recipe.inputs ?? {})) {
      if (spec.required === true && (vars[name] === undefined || vars[name] === null)) {
        throw new Error(`Browser recipe is missing required input '${name}'.`);
      }
    }
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined || value === null || typeof value === "string") continue;
      if (typeof value !== "number" && typeof value !== "boolean"
        || typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
        return browserError("recipe", { recipe: id, steps: [], failureKind: "input",
          message: `Browser recipe input '${name}' must be a scalar with safe numeric precision; pass long identifiers as strings.` });
      }
      vars[name] = String(value);
    }
    const completed: Array<{ action: string; ok: boolean }> = [];
    let activeTargetId = extension?.targetId ?? optionalString(input, "targetId", 512);
    for (let index = 0; index < recipe.steps.length; index += 1) {
      assertCurrent();
      const step = recipe.steps[index]!;
      let failureKind: "input" | "guard" | "expect" | "action" = "input";
      let dispatched = false;
      try {
        const routed = { ...input, ...(activeTargetId ? { targetId: activeTargetId } : {}),
          ...(extension ? { profile: extension.clientId } : {}) };
        const call = recipeStepInput(step, vars, routed);
        if (extension && !activeTargetId && step.action !== "navigate") throw new Error("An extension recipe needs targetId or an initial navigation.");
        const bundled = draft === undefined && this.#recipeProvenance(id) === "builtin";
        if (!bundled) validateResolvedRecipeStep(step, call, site);
        const guard = step.guard === undefined ? undefined : {
          url: interpolateRecipe(step.guard.url, vars),
          ...(step.guard.selector === undefined ? {} : { selector: interpolateRecipe(step.guard.selector, vars) }),
          ...(step.guard.text === undefined ? {} : { text: interpolateRecipe(step.guard.text, vars) })
        };
        if (guard !== undefined) assertRecipeUrl(guard.url, site);
        const expectation = step.expect === undefined ? undefined : {
          ...step.expect,
          ...(step.expect.equals === undefined ? {} : { equals: Object.fromEntries(Object.entries(step.expect.equals)
            .map(([field, expected]) => [field, typeof expected === "string" ? interpolateRecipe(expected, vars) : expected])) })
        };
        if (guard !== undefined && step.action !== "extract") {
          failureKind = "guard";
          if (extension) {
            if (!await extension.checkGuard(guard, step.timeoutMs, this.#activeContext?.sessionId)) throw new BrowserPageGuardError();
          } else {
            const pageId = this.#unifiedPageId(routed);
            if (!await this.#withPageReadLease(pageId, lease => this.#browser.checkPageGuard(pageId, lease, guard, step.timeoutMs))) {
              throw new BrowserPageGuardError();
            }
          }
        }
        assertCurrent();
        if (!extension) this.#unifiedPageId(routed);
        failureKind = "action";
        dispatched = true;
        if (draft !== undefined && suspended) task.repairs.add(recipe.id);
        let result: McpCallResult;
        if (extension) {
          const request = step.action === "evaluate" && !bundled ? requiredRecord(call, "request") : undefined;
          const args = { ...call, ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
            ...(request ? { request: { ...request, fn: browserReadFunction(requiredString(request, "fn", 64 * 1024)) } } : {}) };
          const action = requiredEnum(call, "action", ["navigate", "act", "extract", "requests", "responseBody"] as const);
          result = await this.#executeUserBrowser(action, args, 1, signal, {
            assertCurrent, ...(guard && step.action === "extract" ? { guard } : {})
          });
        } else if (step.action === "extract" && guard !== undefined) {
          const pageId = this.#unifiedPageId(routed);
          result = await this.#withPageReadLease(pageId, async lease => this.#result("extract", await this.#browser.extract(
            pageId, lease, step.extract!, step.timeoutMs, undefined, guard
          )));
        } else if (bundled && step.action === "evaluate") {
          if (step.fn === undefined) throw new Error("Browser recipe evaluate step requires fn.");
          const pageId = this.#unifiedPageId(routed);
          const source = interpolateRecipe(step.fn, vars);
          const value = await this.#withPageReadLease(pageId, (lease) => this.#browser.evaluateBundledRecipe(
            pageId,
            lease,
            source,
            step.timeoutMs
          ));
          result = this.#result("act", { kind: "evaluate", result: value });
        } else {
          result = await this.#executeUnified(call, signal);
        }
        assertCurrent();
        const value = recipeStepValue(step, result);
        const data = result.structuredContent?.["data"];
        const page = isRecord(data) && isRecord(data["page"]) ? data["page"] : undefined;
        if (typeof page?.["id"] === "string") activeTargetId = page["id"];
        if (result.isError || result.structuredContent?.["ok"] === false
          || step.action === "extract" && typeof value === "object" && value !== null && "ok" in value && value.ok === false) {
          throw new Error(`Browser recipe step '${step.action}' returned an error.`);
        }
        if (extension && isRecord(data) && typeof data["targetId"] === "string") {
          const next = data["targetId"];
          if (extension.targetId && extension.targetId !== next) throw new Error("The extension changed the original recipe tab.");
          if (!extension.targetId) {
            const bound = this.#userBrowser!.bindRecipeTarget(next, extension.clientId);
            if (bound.profile !== profile) throw new Error("The original Browser profile changed.");
            extension = bound;
          }
          activeTargetId = next;
        }
        failureKind = "expect";
        assertRecipeExpectation(expectation, value);
        completed.push({ action: step.action, ok: true });
        if (step.as !== undefined) vars[step.as] = value;
      } catch (error) {
        if (error instanceof BrowserPageGuardError) failureKind = "guard";
        if (failureKind !== "guard" && failureKind !== "input") completed.push({ action: step.action, ok: false });
        if (step.optional === true && failureKind === "action") continue;
        let maintenanceMessage: string | undefined;
        if (dispatched && failureKind !== "input" && this.#syncResultEpoch() === epoch) {
          if (draft === undefined || persisted === undefined || suspended) task.failed.add(recipe.id);
          if (!verifying && persisted) maintenanceMessage = await this.#suspendRecipe(persisted, expectedContent, signal);
        }
        return browserError("recipe", {
          recipe: id,
          steps: completed,
          failedStep: index,
          failedAction: step.action,
          failureKind,
          message: error instanceof Error ? error.message : String(error),
          ...(maintenanceMessage === undefined ? {} : { maintenanceMessage })
        });
      }
    }
    let verified = false;
    if (verifying && this.#syncResultEpoch() === epoch) {
      assertCurrent();
      const verifyPage = extension?.targetId ? this.#userBrowser!.capturePageReader(extension.targetId, extension.clientId) : undefined;
      if (extension && !verifyPage) throw new Error("The original extension tab is no longer readable.");
      task.verified.set(recipe.id, { site: site!, content: JSON.stringify(authored), profile, epoch, expectedRecipe: expectedContent,
        ...(extension && verifyPage ? { extension, verifyPage } : {}) });
      verified = true;
    }
    const resolvedOutput = recipe.output === undefined ? undefined : resolveRecipeOutput(recipe.output, vars);
    const advisory = resolvedOutput === undefined ? [] : lintBrowserOutput(resolvedOutput);
    return this.#result("recipe", {
      recipe: recipe.id,
      provenance: draft === undefined ? this.#recipeProvenance(recipe.id) : "user",
      steps: completed,
      ...(verifying ? { verified,
        message: "Execution does not save or activate a recipe. Use saveRecipe with the unchanged draft." } : {}),
      ...(recipe.output === undefined ? {} : { output: resolvedOutput }),
      ...(advisory.length > 0 ? { advisory } : {})
    }, verified ? { id: recipe.id, site: site!, digest: createHash("sha256").update(JSON.stringify(authored)).digest("hex") } : undefined);
  }

  async #suspendRecipe(recipe: BrowserRecipe, expectedRecipe: string | null, signal?: AbortSignal): Promise<string | undefined> {
    const sites = recipe.validation ? [recipe.validation.site] : [...this.#siteGuides.values()].filter(guide => guide.recipes?.includes(recipe.id)).map(guide => guide.site);
    if (sites.length !== 1 || !this.#userKnowledge) return "Reuse is paused in this task. Its original site or durable recipe owner could not be confirmed.";
    const suspended: BrowserRecipe = { ...recipe, validation: { ...recipe.validation, site: sites[0]!, state: "suspended" } };
    const epoch = this.#syncResultEpoch();
    try {
      await this.#userKnowledge.save({ site: sites[0]!, recipe: suspended as unknown as Readonly<Record<string, unknown>>, expectedRecipe,
        assertCurrent: () => { signal?.throwIfAborted(); this.#assertSessionContext(); if (epoch !== this.#syncResultEpoch()) throw new Error("Browser recipe source changed."); } });
      this.#recipes.set(recipe.id, suspended); this.#userRecipeIds.add(recipe.id); this.#refreshKnowledge();
    } catch { return "Reuse is paused in this task. The durable suspension could not be saved; a newer recipe remains unchanged."; }
    return undefined;
  }

  #readSiteGuide(input: Readonly<Record<string, unknown>>): McpCallResult {
    const site = optionalString(input, "site", 256);
    if (site !== undefined && input["intent"] !== undefined) {
      if (!browserExperienceSite(site)) throw new Error("Recipe suggestions require a full site hostname.");
      const intent = requiredString(input, "intent", 4_096, true);
      let extension: UserBrowserRecipeTarget | undefined;
      try { extension = this.#extensionRecipeTarget(input); } catch { /* Public suggestions remain available offline. */ }
      return this.#result("siteguide", { site, recipes: this.#recipeSuggestions(site.toLocaleLowerCase("en-US"), intent, extension)
        .map(recipe => ({ ...recipeSummary(recipe, recipe.id), provenance: this.#recipeProvenance(recipe.id) })) });
    }
    if (site === undefined) {
      const guided = new Set([...this.#siteGuides.values()].flatMap((guide) => [...(guide.recipes ?? [])]));
      return this.#result("siteguide", {
        sites: [...this.#siteGuides.values()].map((guide) => ({
          site: guide.site,
          provenance: this.#siteGuideProvenance(guide.site),
          auth: guide.auth,
          recipes: (guide.recipes ?? []).map((id) => ({
            ...recipeSummary(this.#recipes.get(id), id), provenance: this.#recipeProvenance(id)
          }))
        })).sort((left, right) => left.site.localeCompare(right.site)),
        recipesWithoutGuide: [...this.#recipes.values()]
          .filter((recipe) => !guided.has(recipe.id))
          .map((recipe) => ({ ...recipeSummary(recipe, recipe.id), provenance: this.#recipeProvenance(recipe.id) }))
      });
    }
    const guide = this.#siteGuides.get(site) ?? [...this.#siteGuides.values()].find(value => Array.isArray(value["aliases"]) && value["aliases"].includes(site));
    if (guide === undefined) throw new Error(`No browser site guide exists for '${site}'.`);
    return this.#result("siteguide", {
      provenance: this.#siteGuideProvenance(site),
      data: guide,
      recipes: (guide.recipes ?? []).map((id) => ({
        ...recipeSummary(this.#recipes.get(id), id), provenance: this.#recipeProvenance(id)
      }))
    });
  }

  async #saveRecipe(input: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<McpCallResult> {
    if (!this.#userKnowledge) throw new Error("Durable Browser recipe saving is unavailable on this host.");
    const site = requiredString(input, "site", 256);
    const draft = requiredRecord(input, "recipeDraft");
    if (draft["validation"] !== undefined) throw new Error("Recipe validation is owned by the host.");
    const recipe = validateRecipe(draft);
    validateUserRecipeSafety(recipe);
    validateRecipeDraft(recipe, site);
    const epoch = this.#syncResultEpoch(), task = this.#recipeTask();
    const deferred = input["deferValidation"] === undefined ? false : requiredBoolean(input, "deferValidation");
    const proof = deferred ? undefined : task.verified.get(recipe.id);
    const extension = this.#extensionRecipeTarget(input, proof?.extension?.targetId);
    const profile = extension?.profile ?? this.#currentMode();
    const persisted = this.#recipes.get(recipe.id);
    if (persisted?.validation && (persisted.validation.site !== site || persisted.validation.profile !== undefined && persisted.validation.profile !== profile)) {
      throw new Error("A recipe revision must retain its original site and Browser profile.");
    }
    if (deferred) {
      const issue = deferredBrowserRecipeIssue(recipe); if (issue) throw new Error(issue);
      if (persisted) throw new Error("An unverified candidate cannot replace an existing recipe. Validate the revision first.");
    } else if (!proof || proof.site !== site || proof.content !== JSON.stringify(recipe) || proof.profile !== profile || proof.epoch !== epoch) {
      throw new Error("Validate the unchanged recipeDraft with action=recipe and site in this task before saving it.");
    }
    const assertCurrent = () => {
      signal?.throwIfAborted(); this.#assertSessionContext();
      if (this.#syncResultEpoch() !== epoch) throw new Error("Browser recipe source retired before saving.");
      extension?.assertCurrent();
      proof?.extension?.assertCurrent();
      if (proof?.extension && extension?.targetId !== proof.extension.targetId) throw new Error("The original recipe tab changed.");
    };
    assertCurrent();
    if (proof?.verifyPage) { await proof.verifyPage(); assertCurrent(); }
    const guideValue = optionalRecord(input, "siteGuideDraft");
    const guide = guideValue === undefined ? undefined : validateSiteGuide(guideValue);
    if (guide !== undefined && guide.site !== site) throw new Error("Browser site guide must match the requested site.");
    const saved: BrowserRecipe = { ...recipe, validation: { site, state: deferred ? "candidate" : "active", profile } };
    await this.#userKnowledge.save({
      site,
      recipe: saved as unknown as Readonly<Record<string, unknown>>,
      expectedRecipe: proof?.expectedRecipe ?? null,
      assertCurrent,
      ...(guide === undefined ? {} : { siteGuide: guide as Readonly<Record<string, unknown>> })
    });
    this.#recipes.set(recipe.id, saved);
    this.#userRecipeIds.add(recipe.id);
    task.verified.delete(recipe.id); task.failed.delete(recipe.id);
    if (guide !== undefined) {
      this.#siteGuides.set(site, guide);
      this.#userSiteGuideIds.add(site);
    }
    this.#refreshKnowledge();
    return this.#result("saveRecipe", {
      saved: true,
      site,
      recipeId: recipe.id,
      state: saved.validation!.state,
      provenance: this.#recipeProvenance(recipe.id)
    });
  }

  #recipeProvenance(id: string): "builtin" | "user" | "overridden" {
    if (this.#userRecipeIds.has(id)) return this.#builtin.recipes.has(id) ? "overridden" : "user";
    return "builtin";
  }

  #siteGuideProvenance(site: string): "builtin" | "user" | "overridden" {
    if (this.#userSiteGuideIds.has(site)) return this.#builtin.guides.has(site) ? "overridden" : "user";
    return "builtin";
  }

  async #act(
    input: Readonly<Record<string, unknown>>,
    action: Parameters<BrowserProvider["act"]>[2]
  ): Promise<McpCallResult> {
    const pageId = requiredString(input, "page_id", 512);
    this.#assertPageContext(pageId);
    return this.#withLease(async (lease) => textResult({
      page: publicPage(await this.#browser.act(pageId, lease, action))
    }));
  }

  async #recordScreenshot(pageId: string, screenshot: Uint8Array, mimeType = "image/png"): Promise<void> {
    if (this.#state === undefined) return;
    this.#assertPageContext(pageId);
    const capturedAt = Date.now();
    const artifact = await this.#artifacts.ingestBytes(screenshot, {
      fileName: `${pageId}.${mimeType === "image/jpeg" ? "jpg" : "png"}`,
      mimeType,
      expiresAt: capturedAt + 24 * 60 * 60_000
    });
    this.#assertPageContext(pageId);
    this.#state.recordScreenshot({
      browserProviderId: this.#browser.id,
      pageId,
      generation: this.generation,
      artifactId: artifact.id,
      blob: {
        id: artifact.id,
        sha256: artifact.sha256,
        byteLength: artifact.byteLength,
        mimeType: artifact.mimeType,
        ...(artifact.fileName === undefined ? {} : { fileName: artifact.fileName })
      },
      capturedAt
    });
    this.#state.recordActivity({
      at: capturedAt,
      type: "action",
      pageId,
      detail: "screenshot"
    });
  }

  async #withPageReadLease<T>(pageId: string, callback: (lease: BrowserLease) => Promise<T>): Promise<T> {
    return this.#withLease(async lease => { await this.#assertPageReadable(pageId); const result = await callback(lease); await this.#assertPageReadable(pageId); return result; });
  }

  async #assertPageReadable(pageId: string, requirePresent = false): Promise<void> {
      this.#assertPageContext(pageId);
      if (!hasSecretPages() && !requirePresent) return;
      const generation = this.#browser.generation;
      this.#assertPageContext(pageId);
      const page = (await this.#browser.listPages()).find(value => value.id === pageId);
      this.#assertPageContext(pageId);
      if (!page || this.#browser.generation !== generation) throw new Error("The Browser page changed before the read.");
      if (isSecretPage(page.url)) throw new Error("This page is a sign-in handed to the user through Joko, so they may have typed a secret here. Script evaluation, network and console reads are paused until this tab leaves the page. Use snapshot or screenshot, or navigate on.");
  }

  async #withLease<T>(callback: (lease: BrowserLease) => Promise<T>, shouldRefresh: (result: T) => boolean = () => true): Promise<T> {
    this.#assertSessionContext();
    for (const pageId of this.#activePageIds) this.#assertPageContext(pageId);
    const leaseOwner = this.#activeContext === undefined
      ? `pi-browser:${randomUUID()}`
      : `pi-browser:${this.#activeContext.requestIdentity!}`;
    const lease = this.#browser.acquireAgentLease(leaseOwner, 60_000);
    try {
      const result = await callback(lease);
      if (shouldRefresh(result)) await this.#refreshActivePageDescriptors();
      this.#assertSessionContext();
      for (const pageId of this.#activePageIds) this.#assertPageContext(pageId);
      return result;
    } finally {
      try {
        await this.#browser.releaseAgentLease(lease);
      } catch {
        // Browser recovery intentionally fences stale leases.
      }
    }
  }

  async #startForExplicitOpen(): Promise<void> {
    if (!this.#browser.running) await this.#browser.start();
  }

  #assertSessionContext(): void {
    const context = this.#activeContext;
    if (context === undefined) return;
    if (context.projectRead) context.assertCurrent?.();
    if (this.#state === undefined) throw new Error("Browser product authority is unavailable.");
    this.#state.assertSessionAuthority({
      sessionId: context.sessionId,
      targetId: context.targetId,
      bindingGeneration: context.generation
    });
  }

  #assertPageContext(pageId: string): RecoverableBrowserPageRecord | undefined {
    const context = this.#activeContext;
    if (context === undefined) { this.#activePageIds.add(pageId); return undefined; }
    if (this.#state === undefined) throw new Error("Browser product authority is unavailable.");
    const page = this.#state.assertPageAuthority({
      browserProviderId: this.#browser.id,
      pageId,
      browserGeneration: this.#browser.generation,
      sessionId: context.sessionId,
      targetId: context.targetId,
      bindingGeneration: context.generation
    });
    this.#activePageIds.add(pageId);
    return page;
  }

  #assertUploadArtifact(artifactId: string): void {
    if (!this.#activeContext) return;
    this.#assertSessionContext();
    if (!this.#state) throw new Error("Browser upload authority is unavailable.");
    this.#state.assertUploadArtifact(this.#activeContext, artifactId);
  }

  #uploadOwner(pageId: string, artifactIds: readonly string[], signal: AbortSignal | undefined): BrowserTransferConnection {
    const context = this.#activeContext;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (this.#activeContext !== context) throw new Error("The Browser tool invocation has retired.");
      context?.assertCurrent?.();
      this.#assertPageContext(pageId);
      for (const id of artifactIds) this.#assertUploadArtifact(id);
    };
    assertCurrent();
    const documentId = this.#browser.uploadDocumentId(pageId);
    if (documentId === undefined) throw new Error("The Browser upload document is unavailable.");
    return { id: `pi-browser:${this.generation}`, documentId, assertCurrent };
  }

  async #listVisiblePages(directoryPages?: ReadonlySet<string>): Promise<readonly BrowserPageState[]> {
    const context = this.#activeContext;
    const generation = this.#browser.generation;
    this.#assertSessionContext();
    const all = await this.#browser.listPages();
    const pages = directoryPages === undefined ? all : all.filter(page => directoryPages.has(page.id));
    if (directoryPages !== undefined) {
      if (this.#browser.generation !== generation) throw new Error("Browser page authority changed during enumeration.");
      for (const page of pages) this.#activePageIds.add(page.id);
    }
    if (context === undefined) return pages;
    if (this.#state === undefined || this.#browser.generation !== generation) {
      throw new Error("Browser page authority changed during enumeration.");
    }
    const visible = pages.filter((page) => {
      const owner = this.#state?.findRecoverablePage(this.#browser.id, page.id);
      return owner?.generation === generation &&
        owner.sessionId === context.sessionId &&
        owner.targetId === context.targetId &&
        owner.bindingGeneration === context.generation;
    });
    this.#assertSessionContext();
    return visible;
  }

  async #assertNoForeignLivePages(): Promise<void> {
    if (this.#activeContext === undefined || !this.#browser.running) return;
    const generation = this.#browser.generation;
    const all = await this.#browser.listPages();
    const visible = await this.#listVisiblePages();
    if (this.#browser.generation !== generation || all.length !== visible.length) {
      throw new Error("Browser lifecycle action is fenced by another page authority.");
    }
  }

  async #refreshActivePageDescriptors(): Promise<void> {
    const context = this.#activeContext;
    if (context === undefined || this.#activePageIds.size === 0) return;
    if (this.#state === undefined) throw new Error("Browser product authority is unavailable.");
    const generation = this.#browser.generation;
    const pages = await this.#browser.listPages();
    if (this.#browser.generation !== generation) throw new Error("Browser generation changed during page publication.");
    this.#assertSessionContext();
    for (const pageId of this.#activePageIds) {
      const owner = this.#assertPageContext(pageId);
      const page = pages.find((candidate) => candidate.id === pageId);
      if (owner === undefined || page === undefined) throw new Error("Browser page was fenced before publication.");
      this.#state.recordHumanPage({
        browserProviderId: this.#browser.id,
        pageId,
        generation,
        sessionId: owner.sessionId,
        targetId: owner.targetId,
        bindingGeneration: owner.bindingGeneration,
        url: validateTakeoverNavigationUrl(page.url),
        title: page.title,
        updatedAt: Date.now()
      }, { active: this.#state.activePageId(this.#browser.id) === pageId });
    }
  }

  #bridgeEffectAuthority(
    browserProviderId = this.#browser.id,
    providerGeneration = this.#activeContext?.providerGeneration
  ): BrowserBridgeEffectAuthority {
    const context = this.#activeContext;
    if (context === undefined || this.#state === undefined) throw new Error("Browser bridge effect authority is unavailable.");
    return {
      sessionId: context.sessionId,
      targetId: context.targetId,
      bindingGeneration: context.generation,
      requestIdentity: context.requestIdentity!,
      effectIdentity: context.effectIdentity!,
      requestBodyHash: context.requestBodyHash!,
      browserProviderId,
      providerGeneration: providerGeneration!
    };
  }

  async #openOwnedPage(
    url: string | undefined,
    label: string | undefined,
    result: (page: BrowserPageState) => McpCallResult
  ): Promise<McpCallResult> {
    if (this.#activeContext === undefined) {
      await this.#startForExplicitOpen();
      return this.#withLease(async (lease) => result(await this.#browser.createPage(lease, url, label)));
    }
    if (this.#state === undefined) throw new Error("Browser product authority is unavailable.");
    const authority = this.#bridgeEffectAuthority();
    const claim = this.#state.claimBrowserPageOpen<McpCallResult>(authority);
    if (claim.replayed) {
      if (claim.value === undefined) throw new Error("Browser page effect replay is incomplete.");
      return claim.value;
    }
    let page: BrowserPageState | undefined;
    let lease: BrowserLease | undefined;
    let committed = false;
    try {
      await this.#startForExplicitOpen();
      this.#assertSessionContext();
      lease = this.#browser.acquireAgentLease(`pi-browser:${authority.requestIdentity}`, 60_000);
      const browserGeneration = this.#browser.generation;
      page = await this.#browser.createPage(lease, url, label);
      if (this.#browser.generation !== browserGeneration) {
        throw new Error("Browser page generation changed before publication.");
      }
      const value = result(page);
      const completed = this.#state.completeBrowserPageOpen(claim, authority, {
        browserProviderId: this.#browser.id,
        pageId: page.id,
        generation: this.#browser.generation,
        sessionId: authority.sessionId,
        targetId: authority.targetId,
        bindingGeneration: authority.bindingGeneration,
        url: validateTakeoverNavigationUrl(page.url),
        title: page.title,
        updatedAt: Date.now()
      }, value);
      committed = true;
      return completed;
    } catch (error) {
      if (page !== undefined && lease !== undefined) {
        await this.#browser.closePage(page.id, lease).catch(() => undefined);
      }
      if (!committed) {
        try { this.#state.failBrowserPageOpen(claim); } catch { /* Preserve the original bounded failure. */ }
      }
      throw error;
    } finally {
      if (lease !== undefined) await this.#browser.releaseAgentLease(lease).catch(() => undefined);
    }
  }

  #resultOwner(): string {
    const context = this.#activeContext;
    return context ? JSON.stringify([context.sessionId, context.targetId, context.generation, context.providerGeneration]) : "local-service";
  }
  #currentMode(): BrowserAutomationMode {
    return this.#activeMode?.() ?? this.#browser.targetMode;
  }

  #recordExtensionPage(id: string, profile?: string): void {
    if (!this.#extensionChecks) return;
    const check = this.#userBrowser?.capturePageReader?.(id, profile);
    if (!check) this.#extensionChecks = undefined;
    else this.#extensionChecks.set(id, check);
  }

  #extensionGuard(signal?: AbortSignal): () => void {
    const context = this.#activeContext;
    const generation = this.#browser.generation;
    return () => {
      signal?.throwIfAborted();
      if (this.#activeContext !== context || this.#browser.generation !== generation || this.#currentMode() !== "user-browser") {
        throw new Error("The original browser connection changed.");
      }
      context?.assertCurrent?.();
      this.#assertSessionContext();
    };
  }

  async #executeUserBrowser(
    action: BrowserAutomationAction,
    input: Readonly<Record<string, unknown>>,
    imageCount: number,
    signal?: AbortSignal,
    recipe?: { readonly assertCurrent: () => void; readonly guard?: BrowserPageGuard }
  ): Promise<BridgeToolCallResult> {
    if (this.#userBrowser === undefined) {
      return browserError(action, {
        errorCode: "BROWSER_RUNTIME_NOT_CONFIGURED",
        message: "The user-browser extension bridge is not configured on this Orchestrator node."
      });
    }
    const callRequest: UserBrowserCallRequest = {
      action,
      ...(typeof input["profile"] === "string" ? { profile: input["profile"] } : {}),
      ...(typeof input["url"] === "string" ? { url: input["url"] } : {}),
      ...(typeof input["timeoutMs"] === "number" ? { timeoutMs: input["timeoutMs"] } : {}),
      ...(action === "extract" ? { extract: requiredRecord(input, "extract") as unknown as BrowserExtractSpec } : {}),
      ...(recipe?.guard ? { recipeGuard: recipe.guard } : {}),
      ...(typeof input["targetId"] === "string" ? { targetId: input["targetId"] } : {}),
      ...(typeof input["label"] === "string" ? { label: input["label"] } : {}),
      ...(typeof input["limit"] === "number" ? { limit: input["limit"] } : {}),
      ...(typeof input["maxChars"] === "number" ? { maxChars: input["maxChars"] } : {}),
      ...(typeof input["selector"] === "string" ? { selector: input["selector"] } : {}),
      ...(typeof input["frame"] === "string" ? { frame: input["frame"] } : {}),
      ...(typeof input["interactive"] === "boolean" ? { interactive: input["interactive"] } : {}),
      ...(typeof input["fullPage"] === "boolean" ? { fullPage: input["fullPage"] } : {}),
      ...(typeof input["ref"] === "string" ? { ref: input["ref"] } : {}),
      ...(input["type"] === "png" || input["type"] === "jpeg" ? { type: input["type"] } : {}),
      ...(typeof input["filter"] === "string" ? { filter: input["filter"] } : {}),
      ...(typeof input["clear"] === "boolean" ? { clear: input["clear"] } : {}),
      ...(typeof input["accept"] === "boolean" ? { accept: input["accept"] } : {}),
      ...(typeof input["promptText"] === "string" ? { promptText: input["promptText"] } : {}),
      ...(Array.isArray(input["paths"]) ? { paths: input["paths"].filter((item): item is string => typeof item === "string") } : {}),
      ...(typeof input["inputRef"] === "string" ? { inputRef: input["inputRef"] } : {}),
      ...(typeof input["proxyServer"] === "string" ? { proxyServer: input["proxyServer"] } : {}),
      ...(Array.isArray(input["proxyAllowedHostnames"])
        ? { proxyAllowedHostnames: input["proxyAllowedHostnames"].filter((item): item is string => typeof item === "string") }
        : {}),
      ...(this.#activeContext?.sessionId ? { taskId: this.#activeContext.sessionId } : {}),
      ...(isRecord(input["request"]) ? { request: input["request"] } : {})
    };
    const extensionGuard = this.#extensionGuard(signal);
    const assertCurrent = () => { extensionGuard(); recipe?.assertCurrent(); };
    assertCurrent();
    const outcome = await this.#userBrowser.call(callRequest, assertCurrent);
    assertCurrent();
    if (!outcome.ok) {
      if (recipe?.guard && outcome.errorCode === "BROWSER_PAGE_GUARD_MISMATCH") throw new BrowserPageGuardError();
      return browserError(action, {
        errorCode: outcome.errorCode ?? "BROWSER_RUNTIME_ACTION_FAILED",
        message: outcome.message ?? "User browser action failed.",
        ...(outcome.data === undefined ? {} : outcome.data)
      });
    }
    let data: Record<string, unknown> = { ...(outcome.data ?? {}) };
    const sourceId = typeof data["targetId"] === "string" ? data["targetId"] : callRequest.targetId;
    if (sourceId && action !== "close") this.#recordExtensionPage(sourceId, callRequest.profile);
    if (action === "screenshot") {
      const inline = await browserInlineImage(extensionScreenshotBytes(data), data["mimeType"], MAX_EXTENSION_SCREENSHOT_BYTES, imageCount);
      return this.#mixedResult(action, { backend: "user-browser", ...screenshotMetadata(data), ...inline.metadata }, [inline.image]);
    }
    if (action === "open") {
      const sameSiteTabs = await this.#listUserBrowserSameSiteTabs(input, data);
      if (sameSiteTabs.length > 0) {
        data = { ...data, sameSiteTabs, sameSiteHint: buildSameSiteHint(sameSiteTabs) };
      }
    }
    if (action === "snapshot") {
      const targetId = typeof data["targetId"] === "string"
        ? data["targetId"]
        : isRecord(data["page"]) && typeof data["page"]["id"] === "string"
          ? data["page"]["id"]
          : typeof input["targetId"] === "string" ? input["targetId"] : undefined;
      const pageUrl = typeof data["url"] === "string"
        ? data["url"]
        : isRecord(data["page"]) && typeof data["page"]["url"] === "string" ? data["page"]["url"] : undefined;
      const loginWall = await this.#detectUserBrowserLoginWall(targetId, pageUrl, callRequest.profile, assertCurrent);
      assertCurrent();
      delete data["loginWall"];
      if (loginWall !== null) data = { loginWall, ...data };
    }
    if (action === "extract" || action === "recipe" || (action === "act" && isRecord(input["request"]) && input["request"]["kind"] === "evaluate")) {
      const advisory = lintBrowserOutput(data["result"] ?? data["output"] ?? data);
      if (advisory.length > 0) data = { ...data, advisory };
    }
    return this.#result(action, data);
  }

  #syncResultEpoch(): string {
    const epoch = JSON.stringify([this.#browser.id, this.#browser.generation, this.#currentMode()]);
    if (epoch !== this.#resultEpoch) { this.#results.clear(); this.#recipeTasks.clear(); this.#resultEpoch = epoch; }
    return epoch;
  }
  #mixedResult(action: string, data: unknown, extraContent: readonly unknown[],
    recipeVerification?: { readonly id: string; readonly site: string; readonly digest: string }): McpCallResult {
    const publicData = action === "readResult" ? data : sanitizePublicPayload(data, 0);
    // This receipt is computed by the host after a successful guarded trial.
    // Its digest is protocol metadata, not opaque page text to redact.
    const payload = { ok: true, action, data: recipeVerification === undefined ? publicData
      : { ...publicData as Readonly<Record<string, unknown>>, verification: recipeVerification } };
    return { content: [{ type: "text", text: serializeBrowserPayload(payload) }, ...extraContent], structuredContent: payload, isError: false };
  }
  #result(action: string, data: unknown, recipeVerification?: { readonly id: string; readonly site: string; readonly digest: string }): McpCallResult {
    return this.#mixedResult(action, data, [], recipeVerification);
  }

  #loginWall(value: unknown): BrowserLoginWallInfo | null {
    const wall = parseLoginWallProbe(value);
    const context = this.#activeContext;
    if (!wall || !context?.localProductScope || !context.pluginMarketSearchAvailable) return wall;
    const owner = JSON.stringify([context.targetId, context.generation]);
    if (this.#marketHints.get(context.sessionId) === owner) return wall;
    try {
      if (!context.pluginMarketSearchAvailable()) return wall;
      // Changing browser modes does not replace the original task or its sign-in advice.
      if (this.#marketHints.size >= 512 && !this.#marketHints.has(context.sessionId)) {
        for (const id of this.#marketHints.keys()) if (this.#isRecipeSessionRetired?.(id)) this.#marketHints.delete(id);
        if (this.#marketHints.size >= 512) return wall;
      }
    } catch { return wall; }
    this.#marketHints.set(context.sessionId, owner);
    return { ...wall, hint: wall.hint +
      " Before asking the owner to sign in, if you have not checked yet, use mcp__joko_plugin_market__search_plugins to look for a plugin for this service." };
  }

  async #detectLoginWallWithLease(
    pageId: string,
    pageUrl: string | undefined,
    lease: BrowserLease
  ): Promise<BrowserLoginWallInfo | null> {
    if (pageUrl !== undefined && isSecretPage(pageUrl)) return null;
    try {
      await this.#assertPageReadable(pageId);
      const checked = await this.#browser.inspectLoginFields(pageId, lease);
      await this.#assertPageReadable(pageId);
      return this.#loginWall(checked);
    } catch {
      return null;
    }
  }

  async #detectUserBrowserLoginWall(
    targetId: string | undefined,
    pageUrl: string | undefined,
    profile: string | undefined,
    assertCurrent: () => void
  ): Promise<BrowserLoginWallInfo | null> {
    if (this.#userBrowser === undefined || targetId === undefined) return null;
    if (pageUrl !== undefined && isSecretPage(pageUrl)) return null;
    try {
      assertCurrent();
      const checked = await this.#userBrowser.call({
        action: "act",
        targetId,
        ...(profile ? { profile } : {}),
        ...(this.#activeContext ? { taskId: this.#activeContext.sessionId } : {}),
        loginProbe: true, timeoutMs: 2_000,
        request: { kind: "evaluate", fn: LOGIN_WALL_FN, timeoutMs: 2_000 }
      }, assertCurrent);
      assertCurrent();
      if (!checked.ok) return null;
      return this.#loginWall(checked.data?.["result"]);
    } catch {
      return null;
    }
  }

  async #attachLocalSameSiteTabs(
    opened: BridgeToolCallResult,
    directoryPages?: ReadonlySet<string>
  ): Promise<BridgeToolCallResult> {
    const payload = opened.structuredContent;
    const data = isRecord(payload?.["data"]) ? payload["data"] : undefined;
    const tab = isRecord(data?.["tab"]) ? data["tab"] : undefined;
    const openedId = typeof tab?.["id"] === "string" ? tab["id"] : undefined;
    const openedUrl = typeof tab?.["url"] === "string" ? tab["url"] : undefined;
    const host = extractSameSiteHostname(openedUrl);
    if (opened.isError || payload?.["ok"] !== true || data === undefined || openedId === undefined || host === undefined) {
      return opened;
    }
    try {
      const visible = await Promise.race([
        this.#listVisiblePages(directoryPages),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), SAME_SITE_TABS_TIMEOUT_MS))
      ]);
      if (!Array.isArray(visible)) return opened;
      const sameSiteTabs: SameSiteTabSummary[] = [];
      for (const page of visible) {
        if (page.id === openedId) continue;
        if (extractSameSiteHostname(page.url) !== host) continue;
        sameSiteTabs.push({
          targetId: page.id,
          url: sanitizeBrowserUrlForDisplay(page.url),
          ...(page.title ? { title: redactModelText(page.title).slice(0, 120) } : {}),
          owner: "joko"
        });
        if (sameSiteTabs.length >= SAME_SITE_TABS_LIMIT) break;
      }
      if (sameSiteTabs.length === 0) return opened;
      return this.#result("open", {
        ...data,
        sameSiteTabs,
        sameSiteHint: buildSameSiteHint(sameSiteTabs)
      });
    } catch {
      return opened;
    }
  }

  async #listUserBrowserSameSiteTabs(
    input: Readonly<Record<string, unknown>>,
    openedData: Readonly<Record<string, unknown>>
  ): Promise<readonly SameSiteTabSummary[]> {
    if (this.#userBrowser === undefined) return [];
    const tab = isRecord(openedData["tab"]) ? openedData["tab"] : undefined;
    const openedId = typeof openedData["targetId"] === "string"
      ? openedData["targetId"]
      : typeof tab?.["targetId"] === "string"
        ? tab["targetId"]
        : typeof tab?.["id"] === "string" ? tab["id"] : undefined;
    const openedUrl = typeof openedData["url"] === "string"
      ? openedData["url"]
      : typeof tab?.["url"] === "string" ? tab["url"] : undefined;
    const host = extractSameSiteHostname(openedUrl);
    if (host === undefined) return [];
    try {
      const listed = await Promise.race([
        this.#userBrowser.call({
          action: "tabs", passive: true,
          ...(typeof input["profile"] === "string" ? { profile: input["profile"] } : {})
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), SAME_SITE_TABS_TIMEOUT_MS))
      ]);
      const tabs = listed?.ok && Array.isArray(listed.data?.["tabs"]) ? listed.data["tabs"] : [];
      const out: SameSiteTabSummary[] = [];
      for (const item of tabs) {
        if (!isRecord(item)) continue;
        const url = typeof item["url"] === "string" ? item["url"] : "";
        const rawTargetId = typeof item["targetId"] === "string" ? item["targetId"] : typeof item["id"] === "string" ? item["id"] : "";
        const suggestedId = typeof item["suggestedTargetId"] === "string" ? item["suggestedTargetId"] : rawTargetId;
        if (!url || !suggestedId || (openedId !== undefined && rawTargetId === openedId)) continue;
        if (extractSameSiteHostname(url) !== host) continue;
        const owner = item["owner"] === "user"
          ? "user"
          : item["owner"] === "joko" || item["owner"] === "agent"
            ? "joko"
            : undefined;
        out.push({
          targetId: suggestedId,
          url: sanitizeBrowserUrlForDisplay(url),
          ...(typeof item["title"] === "string" && item["title"].length > 0 ? { title: redactModelText(item["title"]).slice(0, 120) } : {}),
          ...(owner === undefined ? {} : { owner })
        });
        if (out.length >= SAME_SITE_TABS_LIMIT) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  async #closeOwnedPage(pageId: string, result: () => McpCallResult): Promise<McpCallResult> {
    this.#assertPageContext(pageId);
    return this.#withLease(async (lease) => {
      await this.#browser.closePage(pageId, lease);
      this.#state?.closeHumanPage(this.#browser.id, pageId, lease.generation);
      this.#activePageIds.delete(pageId);
      this.#assertSessionContext();
      return result();
    });
  }
}

/** Preserve small receipts, especially the failed step, even when an earlier read was huge. */
function compactBatchStep(step: unknown): unknown {
  if (!isRecord(step)) return null;
  const text = serializeBrowserPayload(step);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= Math.floor((MAXIMUM_UNIFIED_RESULT_BYTES - 4096) / BATCH_MAX_STEPS)) return step;
  const targetId = extractResultTargetId(isRecord(step["data"]) ? step["data"] : undefined);
  const compact: Record<string, unknown> = { ok: step["ok"] === true, truncated: true, bytes };
  if (targetId) compact["targetId"] = targetId.slice(0, 512);
  for (const key of ["action", "errorCode", "error", "reason", "message"]) {
    if (typeof step[key] === "string") compact[key] = step[key].slice(0, 384);
  }
  return compact;
}

function serializeBrowserPayload(value: unknown): string {
  // Durable receipts canonicalize object keys. Produce the same text before
  // persistence and on replay so an acknowledged effect keeps its exact reply.
  return JSON.stringify(value, (_key, item: unknown) => isRecord(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);
}

function boundedBrowserResult(payload: { readonly ok: true; readonly action: string; readonly data: unknown }, extraContent: readonly unknown[], retained?: { readonly cache: BrowserResultCache; readonly source: BrowserResultSource }): McpCallResult {
  const action = payload.action;
  const digest = retained?.cache.digest(payload, retained.source);
  if (digest) return { content: [{ type: "text", text: JSON.stringify(digest) }, ...extraContent], structuredContent: digest, isError: !digest.ok };
  const serialized = serializeBrowserPayload(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAXIMUM_UNIFIED_RESULT_BYTES) {
    const byteSize = Buffer.byteLength(serialized, "utf8");
    let previewCharacters = Math.min(serialized.length, Math.floor(MAXIMUM_UNIFIED_RESULT_BYTES / 2));
    let limited = truncatedBrowserPayload(action, byteSize, serialized.slice(0, previewCharacters));
    let limitedText = JSON.stringify(limited);
    while (Buffer.byteLength(limitedText, "utf8") > MAXIMUM_UNIFIED_RESULT_BYTES && previewCharacters > 0) {
      previewCharacters = Math.max(0, previewCharacters - Math.ceil(previewCharacters / 8));
      limited = truncatedBrowserPayload(action, byteSize, serialized.slice(0, previewCharacters));
      limitedText = JSON.stringify(limited);
    }
    return {
      content: [{ type: "text", text: limitedText }, ...extraContent],
      structuredContent: limited,
      isError: false
    };
  }
  return {
    content: [{ type: "text", text: serialized }, ...extraContent],
    structuredContent: payload,
    isError: false
  };
}

function truncatedBrowserPayload(action: string, byteSize: number, preview: string): {
  readonly ok: true;
  readonly action: string;
  readonly data: Readonly<Record<string, unknown>>;
} {
  return {
    ok: true,
    action,
    data: { truncated: true, byteSize, limit: MAXIMUM_UNIFIED_RESULT_BYTES, preview }
  };
}

function browserError(action: string, data: Readonly<Record<string, unknown>>): McpCallResult {
  const payload = { ok: false, action, ...sanitizePublicPayload(data, 0) as Readonly<Record<string, unknown>> };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true
  };
}

function sanitizePublicPayload(value: unknown, depth: number): unknown {
  if (depth > 16) return "[truncated depth]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactModelText(value);
  if (Array.isArray(value)) {
    const selected = value.slice(0, 1_000).map((item) => sanitizePublicPayload(item, depth + 1));
    if (value.length > 1_000) selected.push(`[truncated:${value.length - 1_000} items]`);
    return selected;
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    const entries = Object.entries(value);
    for (const [key, item] of entries.slice(0, 1_000)) {
      output[key] = /(?:^|[_-])(?:access|auth|bearer|cookie|credential|jwt|key|password|secret|session|signature|token)(?:$|[_-])/iu.test(key)
        ? "[redacted]"
        : sanitizePublicPayload(item, depth + 1);
    }
    if (entries.length > 1_000) output["[truncated:properties]"] = entries.length - 1_000;
    return output;
  }
  return String(value);
}

function redactModelText(value: string): string {
  let safe = value.replaceAll("\0", "");
  safe = safe.replace(/https?:\/\/[^\s<>"']+/giu, (candidate) => sanitizeBrowserUrlForDisplay(candidate));
  safe = safe.replace(
    /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*[^\r\n]*/giu,
    "[redacted header]"
  );
  safe = safe.replace(/[A-Za-z0-9._~+/=-]{48,}/gu, "[redacted opaque value]");
  safe = safe.replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted authorization]");
  safe = safe.replace(
    /(["']?)(?:access[_-]?token|api[_-]?key|auth|credential|jwt|password|secret|session|signature|token)\1\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/giu,
    "credential=[redacted]"
  );
  safe = safe.replace(/[A-Za-z]:\\(?:[^\s<>:"|?*]+\\)+[^\s<>:"|?*]*/gu, "[redacted local path]");
  return safe;
}

function publicArtifact(value: {
  readonly id: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly fileName?: string;
}): Readonly<Record<string, unknown>> {
  return {
    id: value.id,
    sha256: value.sha256,
    byteSize: value.byteLength,
    mediaType: value.mimeType,
    ...(value.fileName === undefined ? {} : { fileName: value.fileName })
  };
}

function requiredRecord(
  value: Readonly<Record<string, unknown>>,
  key: string
): Readonly<Record<string, unknown>> {
  const candidate = value[key];
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  return candidate as Readonly<Record<string, unknown>>;
}

function optionalRecord(
  value: Readonly<Record<string, unknown>>,
  key: string
): Readonly<Record<string, unknown>> | undefined {
  return value[key] === undefined ? undefined : requiredRecord(value, key);
}

function requiredStringArray(
  value: Readonly<Record<string, unknown>>,
  key: string,
  maximumItems: number,
  maximumLength: number,
  allowEmpty = false
): readonly string[] {
  const candidate = value[key];
  if (!Array.isArray(candidate) || candidate.length < 1 || candidate.length > maximumItems) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  return candidate.map((item) => requiredString({ value: item }, "value", maximumLength, allowEmpty));
}

function requiredEnum<const T extends readonly string[]>(
  value: Readonly<Record<string, unknown>>,
  key: string,
  accepted: T
): T[number] {
  const candidate = requiredString(value, key, 256);
  if (!accepted.includes(candidate)) throw new Error(`Browser tool argument '${key}' is invalid.`);
  return candidate as T[number];
}

function optionalEnum<const T extends readonly string[]>(
  value: Readonly<Record<string, unknown>>,
  key: string,
  accepted: T
): T[number] | undefined {
  return value[key] === undefined ? undefined : requiredEnum(value, key, accepted);
}

function optionalElementQuery(
  value: Readonly<Record<string, unknown>>,
  key: string
): BrowserElementQuery | undefined {
  const record = optionalRecord(value, key);
  if (record === undefined) return undefined;
  const query: BrowserElementQuery = {
    ...(record["css"] === undefined ? {} : { css: requiredString(record, "css", 4_096) }),
    ...(record["role"] === undefined ? {} : { role: requiredString(record, "role", 128) }),
    ...(record["name"] === undefined ? {} : { name: requiredString(record, "name", 2_048) }),
    ...(record["text"] === undefined ? {} : { text: requiredString(record, "text", 2_048) }),
    ...(record["label"] === undefined ? {} : { label: requiredString(record, "label", 2_048) }),
    ...(record["placeholder"] === undefined ? {} : { placeholder: requiredString(record, "placeholder", 2_048) }),
    ...(record["testId"] === undefined ? {} : { testId: requiredString(record, "testId", 2_048) }),
    ...(record["exact"] === undefined ? {} : { exact: requiredBoolean(record, "exact") }),
    ...(record["index"] === undefined ? {} : { index: requiredInteger(record, "index", 0, 10_000) })
  };
  return query;
}

function unifiedElementTarget(
  value: Readonly<Record<string, unknown>>,
  alternateRefKey?: string
): { readonly selector?: string; readonly ref?: string; readonly query?: BrowserElementQuery } {
  return {
    ...(value["selector"] === undefined ? {} : { selector: requiredString(value, "selector", 4_096) }),
    ...(
      value[alternateRefKey ?? "ref"] === undefined
        ? {}
        : { ref: requiredString(value, alternateRefKey ?? "ref", 256) }
    ),
    ...(value["query"] === undefined ? {} : { query: optionalElementQuery(value, "query") })
  };
}

function hasElementTarget(value: { readonly selector?: string; readonly ref?: string; readonly query?: BrowserElementQuery }): boolean {
  return value.selector !== undefined || value.ref !== undefined || value.query !== undefined;
}

function agentWritableResolvedSelector(
  browser: BrowserProvider,
  pageId: string,
  target: { readonly selector?: string; readonly ref?: string; readonly query?: BrowserElementQuery }
): string {
  const selector = browser.resolveElementSelector(pageId, target);
  if (/(?:password|passwd|secret|token|api[-_]?key|credential)/iu.test(selector)) {
    throw new Error("Credential fields require human browser takeover and cannot be filled from model-visible arguments.");
  }
  return selector;
}

const USER_BROWSER_BRIDGE_BYPASS_ACTIONS = new Set<string>([
  "setBackend", "readResult", "recipeHelp", "siteguide", "saveRecipe", "recipe", "batch"
]);

function assertUnifiedRoute(input: Readonly<Record<string, unknown>>, current: BrowserAutomationMode): void {
  const profile = optionalString(input, "profile", 256);
  const target = optionalEnum(input, "target", ["sandbox", "host", "node"] as const);
  if (target === "node" || input["node"] !== undefined) throw new Error("Remote Browser node routing is not configured for this provider.");
  if (current === "user-browser") {
    if (target !== undefined) throw new Error("Browser profile routing must match the target selected in Automation settings.");
    if (profile === "sidebar" || profile === "external") {
      throw new Error("Browser profile routing must match the target selected in Automation settings.");
    }
    return;
  }
  const requested = profile === undefined || profile === "default"
    ? target === undefined ? current : target === "sandbox" ? "sidebar" : "external"
    : profile === "sidebar" || profile === "external" || profile === "user-browser" ? profile : undefined;
  if (requested === undefined) throw new Error("Browser profile must be default, sidebar, external, or user-browser.");
  if (requested !== current) throw new Error("Browser profile routing must match the target selected in Automation settings.");
}

function validateRemoteBrowserInput(
  action: BrowserAutomationAction,
  input: Readonly<Record<string, unknown>>
): BrowserAutomationActKind | undefined {
  if (action === "navigate") agentUrl(requiredString(input, "url", 8_192));
  if (action === "open") {
    const value = optionalString(input, "url", 8_192);
    if (value !== undefined) agentUrl(value);
  }
  if (action === "cdp") {
    const issue = cdpCommandIssue(parseCdpCommands(input["commands"]));
    if (issue !== undefined) throw new Error(issue);
  }
  if (action === "read") {
    if (input["url"] !== undefined) agentUrl(requiredString(input, "url", 8_192));
    if (input["pages"] !== undefined) requiredStringArray(input, "pages", READ_MAX_PAGES, 8_192).forEach(agentUrl);
  }
  if (action === "upload") {
    for (const id of requiredStringArray(input, "paths", 16, 512)) {
      if (/[\\/\0]/u.test(id) || /^[A-Za-z]:/u.test(id)) {
        throw new Error("Remote Browser uploads accept artifact IDs, never service-local paths.");
      }
    }
  }
  if (action === "saveRecipe") {
    validateUserRecipeSafety(validateRecipe(requiredRecord(input, "recipeDraft")));
    const guide = optionalRecord(input, "siteGuideDraft");
    if (guide !== undefined) validateSiteGuide(guide);
  }
  if (action !== "act") return undefined;
  const request = requiredRecord(input, "request");
  assertObjectArguments(request, actRequestSchema, "Browser act request");
  const kind = requiredEnum(request, "kind", actKinds);
  if (kind === "evaluate" || kind === "wait" && request["fn"] !== undefined) {
    validateBrowserEvaluateSource(requiredString(request, "fn", 64 * 1024));
  }
  if (kind === "saveResource") validatePublicBrowserResourceUrl(requiredString(request, "url", 8_192));
  if (kind === "type" || kind === "fill") {
    const serialized = JSON.stringify({
      selector: request["selector"],
      ref: request["ref"],
      query: request["query"],
      fields: request["fields"]
    });
    if (/(?:password|passwd|secret|token|api[-_]?key|credential)/iu.test(serialized)) {
      throw new Error("Credential fields require human Browser takeover and cannot be filled by a remote model action.");
    }
  }
  return kind;
}

function remoteBrowserAuthorityId(nodeId: string): string {
  return `browser_node_${createHash("sha256").update(nodeId, "utf8").digest("hex")}`;
}

function scopedRemotePageId(
  action: BrowserAutomationAction,
  input: Readonly<Record<string, unknown>>
): string | undefined {
  switch (action) {
    case "setBackend": throw new Error("Remote Browser mode switching is not advertised.");
    case "batch": throw new Error("Remote Browser batch requires individual node actions.");
    case "doctor":
    case "status":
    case "start":
    case "stop":
    case "profiles":
    case "tabs":
    case "open":
    case "siteguide":
    case "saveRecipe":
    case "recipeHelp":
      return undefined;
    case "read":
      if (input["url"] !== undefined || input["pages"] !== undefined) return undefined;
      if (typeof input["targetId"] !== "string") {
        throw new Error("Session-scoped remote Browser read without url/pages requires an exact targetId.");
      }
      return requiredString(input, "targetId", 512);
    case "cdp":
      if (typeof input["targetId"] !== "string") {
        throw new Error("Session-scoped remote Browser actions require an exact targetId.");
      }
      return requiredString(input, "targetId", 512);
    case "act": {
      const request = requiredRecord(input, "request");
      const candidate = request["targetId"] ?? input["targetId"];
      if (typeof candidate !== "string") {
        throw new Error("Session-scoped remote Browser actions require an exact targetId.");
      }
      return requiredString({ targetId: candidate }, "targetId", 512);
    }
    case "focus":
    case "close":
    case "snapshot":
    case "screenshot":
    case "navigate":
    case "console":
    case "pdf":
    case "upload":
    case "dialog":
    case "requests":
    case "responseBody":
    case "extract":
    case "recipe":
    case "readResult":
      if (typeof input["targetId"] !== "string") {
        throw new Error("Session-scoped remote Browser actions require an exact targetId.");
      }
      return requiredString(input, "targetId", 512);
  }
}

function remoteActClosesPage(
  action: BrowserAutomationAction,
  input: Readonly<Record<string, unknown>>
): boolean {
  if (action !== "act") return false;
  const request = input["request"];
  return isRecord(request) && request["kind"] === "close";
}

function remoteOpenedPage(data: unknown): BrowserPageState {
  if (!isRecord(data) || !isRecord(data["tab"])) {
    throw new Error("Remote Browser open did not return a bounded page descriptor.");
  }
  const tab = data["tab"];
  const state = tab["state"];
  if (state !== "ready" && state !== "loading" && state !== "crashed") {
    throw new Error("Remote Browser open returned an invalid page state.");
  }
  return {
    id: requiredString(tab, "id", 512),
    url: requiredString(tab, "url", 8_192, true),
    title: requiredString(tab, "title", 1_024, true),
    state,
    ...(typeof tab["canGoBack"] === "boolean" ? { canGoBack: tab["canGoBack"] } : {}),
    ...(typeof tab["canGoForward"] === "boolean" ? { canGoForward: tab["canGoForward"] } : {})
  };
}

function remoteBrowserFailure(): Error {
  return new Error("Remote Browser page creation failed before its owner descriptor committed.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertObjectArguments(
  value: Readonly<Record<string, unknown>>,
  schema: Readonly<Record<string, unknown>>,
  label: string
): void {
  const properties = schema["properties"];
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    throw new Error(`${label} schema is invalid.`);
  }
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) throw new Error(`${label} argument '${key}' is not allowed.`);
  }
}

function containsSemanticQuery(input: Readonly<Record<string, unknown>>): boolean {
  if (input["query"] !== undefined) return true;
  const request = optionalRecord(input, "request");
  if (request === undefined) return false;
  if (request["query"] !== undefined) return true;
  const fields = request["fields"];
  return Array.isArray(fields) && fields.some((field) =>
    typeof field === "object" && field !== null && !Array.isArray(field) && "query" in field
  );
}

function copyRemoteArguments(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const arguments_: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== "target" && key !== "node") arguments_[key] = value;
  }
  const serialized = JSON.stringify(arguments_);
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > MAXIMUM_UNIFIED_RESULT_BYTES) {
    throw new Error("Remote Browser request exceeds its safe byte limit.");
  }
  const parsed = JSON.parse(serialized) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Remote Browser request is invalid.");
  }
  return parsed as Readonly<Record<string, unknown>>;
}

function safeRemoteLabel(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const safe = value.slice(0, 128).replace(/[^A-Za-z0-9_-]/gu, "_");
  return safe === "" ? fallback : safe;
}

function sanitizeRemoteFileName(value: string | undefined, mediaType: string): string {
  if (value !== undefined) return sanitizeBrowserFileName(value);
  if (mediaType === "application/pdf") return "browser-result.pdf";
  return "browser-result.bin";
}

function invalidPage(): BrowserPageState {
  throw new Error("Browser page closed before the action result was projected.");
}

function validateRecipe(value: Readonly<Record<string, unknown>>): BrowserRecipe {
  const id = requiredString(value, "id", 256);
  const rawSteps = value["steps"];
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 256) {
    throw new Error("Browser recipe requires one through 256 steps.");
  }
  const accepted = ["navigate", "click", "type", "select", "wait", "extract", "evaluate", "requests", "responseBody"] as const;
  const steps = rawSteps.map((raw, index): BrowserRecipeStep => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`Browser recipe step ${index} is invalid.`);
    const step = raw as Readonly<Record<string, unknown>>;
    const action = requiredEnum(step, "action", accepted);
    const fn = optionalString(step, "fn", 64 * 1024);
    const guardValue = optionalRecord(step, "guard");
    const guard = guardValue === undefined ? undefined : {
      url: requiredString(guardValue, "url", 8_192),
      ...(guardValue["selector"] === undefined ? {} : { selector: requiredString(guardValue, "selector", 4_096, true) }),
      ...(guardValue["text"] === undefined ? {} : { text: requiredString(guardValue, "text", 64 * 1024, true) })
    };
    const expectValue = optionalRecord(step, "expect");
    const expectation = expectValue === undefined ? undefined : validateRecipeExpectation(expectValue);
    if (expectation !== undefined && action !== "extract" && action !== "evaluate") {
      throw new Error("Browser recipe expect is only supported for extract/evaluate.");
    }
    if ((guard !== undefined || expectation !== undefined) && step["optional"] === true) {
      throw new Error("Browser recipe validation steps cannot be optional.");
    }
    if ((action === "evaluate" || action === "wait") && fn !== undefined) {
      for (const match of fn.matchAll(/\{\{\s*[\w-]+\s*(?:\|\s*([a-z]+)\s*)?\}\}/gu)) {
        if (match[1] !== "js") throw new Error(`Browser recipe step ${index} has unsafe function interpolation.`);
      }
    }
    return {
      action,
      ...(guard === undefined ? {} : { guard }),
      ...(expectation === undefined ? {} : { expect: expectation }),
      ...(step["url"] === undefined ? {} : { url: requiredString(step, "url", 8_192) }),
      ...(step["selector"] === undefined ? {} : { selector: requiredString(step, "selector", 4_096) }),
      ...(fn === undefined ? {} : { fn }),
      ...(step["value"] === undefined ? {} : { value: requiredString(step, "value", MAXIMUM_ACTION_TEXT_LENGTH, true) }),
      ...(step["values"] === undefined ? {} : { values: requiredStringArray(step, "values", 100, 16_384, true) }),
      ...(step["submit"] === undefined ? {} : { submit: requiredBoolean(step, "submit") }),
      ...(step["loadState"] === undefined ? {} : {
        loadState: requiredEnum(step, "loadState", ["load", "domcontentloaded", "networkidle"] as const)
      }),
      ...(step["textGone"] === undefined ? {} : { textGone: requiredString(step, "textGone", MAXIMUM_ACTION_TEXT_LENGTH) }),
      ...(step["timeoutMs"] === undefined ? {} : { timeoutMs: requiredInteger(step, "timeoutMs", 1, MAXIMUM_WAIT_MILLISECONDS) }),
      ...(step["filter"] === undefined ? {} : { filter: requiredString(step, "filter", 4_096, true) }),
      ...(step["maxChars"] === undefined ? {} : { maxChars: requiredInteger(step, "maxChars", 1, 200_000) }),
      ...(step["extract"] === undefined ? {} : { extract: requiredRecord(step, "extract") as unknown as BrowserExtractSpec }),
      ...(step["as"] === undefined ? {} : { as: requiredString(step, "as", 256) }),
      ...(step["optional"] === undefined ? {} : { optional: requiredBoolean(step, "optional") })
    };
  });
  const rawInputs = optionalRecord(value, "inputs");
  const inputs: Record<string, { required?: boolean }> = {};
  for (const [name, raw] of Object.entries(rawInputs ?? {})) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Browser recipe input spec is invalid.");
    const spec = raw as Readonly<Record<string, unknown>>;
    inputs[requiredString({ name }, "name", 256)] = spec["required"] === undefined
      ? {}
      : { required: requiredBoolean(spec, "required") };
  }
  const rawValidation = optionalRecord(value, "validation");
  const validation = rawValidation === undefined ? undefined : {
    site: requiredString(rawValidation, "site", 256),
    state: requiredEnum(rawValidation, "state", ["candidate", "active", "suspended"] as const),
    ...(rawValidation["profile"] === undefined ? {} : { profile: requiredString(rawValidation, "profile", 256, true) })
  };
  if (validation !== undefined && !browserExperienceSite(validation.site)) throw new Error("Browser recipe validation site is invalid.");
  return {
    id,
    ...(value["access"] === undefined ? {} : { access: requiredEnum(value, "access", ["read", "write"] as const) }),
    ...(validation === undefined ? {} : { validation }),
    ...(value["match"] === undefined ? {} : { match: requiredStringArray(value, "match", 256, 256) }),
    ...(value["description"] === undefined ? {} : { description: requiredString(value, "description", 4_096, true) }),
    ...(rawInputs === undefined ? {} : { inputs }),
    steps,
    ...(value["output"] === undefined ? {} : { output: requiredString(value, "output", 4_096, true) })
  };
}

function validateRecipeDraft(recipe: BrowserRecipe, site: string | undefined): void {
  if (!browserExperienceSite(site)) throw new Error("A recipe draft requires site as a full hostname.");
  validateUserRecipeSafety(recipe);
  for (const step of recipe.steps) {
    if (["click", "type", "select", "extract", "evaluate"].includes(step.action) && step.guard === undefined) {
      throw new Error("Interactive and read steps require an exact page guard before draft validation.");
    }
    for (const url of [step.guard?.url, step.action === "navigate" ? step.url : undefined]) {
      if (url === undefined) continue;
      const parsed = new URL(agentUrl(url));
      if (parsed.hostname !== site.toLocaleLowerCase("en-US")) throw new Error("Draft guard and navigation URLs must belong to site.");
    }
  }
  const last = recipe.steps.at(-1);
  if (!last?.expect || !last.as || recipe.output !== `{{${last.as}}}`) throw new Error("The last draft step must validate its result with expect and return it through as/output.");
}

function validateRecipeExpectation(value: Readonly<Record<string, unknown>>): BrowserRecipeExpectation {
  const minCount = value["minCount"] === undefined ? undefined : requiredInteger(value, "minCount", 1, Number.MAX_SAFE_INTEGER);
  const requiredFields = value["requiredFields"] === undefined ? undefined : requiredStringArray(value, "requiredFields", 128, 256);
  const rawEquals = optionalRecord(value, "equals");
  const equals: Record<string, string | number | boolean> = {};
  const entries = Object.entries(rawEquals ?? {});
  if (entries.length > 128) throw new Error("Browser recipe expect has too many fields.");
  for (const [field, expected] of entries) {
    requiredString({ field }, "field", 256);
    if (typeof expected !== "string" && typeof expected !== "boolean" && typeof expected !== "number"
      || typeof expected === "number" && !Number.isFinite(expected)
      || typeof expected === "string" && expected.length > 64 * 1024) {
      throw new Error("Browser recipe expect equals values must be bounded scalars.");
    }
    equals[field] = expected;
  }
  if (minCount === undefined && !requiredFields?.length && entries.length === 0) throw new Error("Browser recipe expect requires a result check.");
  return { ...(minCount === undefined ? {} : { minCount }), ...(requiredFields === undefined ? {} : { requiredFields }),
    ...(rawEquals === undefined ? {} : { equals }) };
}

function assertRecipeExpectation(expectation: BrowserRecipeExpectation | undefined, value: unknown): void {
  if (expectation === undefined) return;
  const record = typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : undefined;
  const rows: readonly unknown[] = Array.isArray(value) ? value : Array.isArray(record?.["records"]) ? record["records"] : record === undefined ? [] : [record];
  if (expectation.minCount !== undefined && rows.length < expectation.minCount) {
    throw new Error(`Browser recipe expect requires at least ${expectation.minCount} records; received ${rows.length}.`);
  }
  if ((expectation.requiredFields?.length || Object.keys(expectation.equals ?? {}).length) && rows.length === 0) {
    throw new Error("Browser recipe expect received an empty result.");
  }
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error("Browser recipe expect requires object records.");
    const fields = row as Readonly<Record<string, unknown>>;
    for (const field of expectation.requiredFields ?? []) {
      const item = fields[field];
      if (item === null || item === undefined || typeof item === "string" && !item.trim()) {
        throw new Error(`Browser recipe expect required field '${field}' is empty.`);
      }
    }
    for (const [field, expected] of Object.entries(expectation.equals ?? {})) {
      if (fields[field] !== expected) throw new Error(`Browser recipe expect field '${field}' did not match.`);
    }
  }
}

function extensionRecipeUnsupported(recipe: BrowserRecipe, extension?: UserBrowserRecipeTarget): boolean {
  return extension?.supportsPageScripts === false && recipe.steps.some(step => step.guard !== undefined
    || ["evaluate", "wait", "requests", "responseBody"].includes(step.action));
}

function assertRecipeUrl(url: string, site?: string): void {
  const resolved = new URL(agentUrl(url));
  if (site !== undefined && resolved.hostname !== site.toLocaleLowerCase("en-US")) {
    throw new Error("Recipe guard and navigation URLs must belong to the original site.");
  }
}

const credentialSelector = /(?:password|passwd|secret|token|api[-_]?key|credential)/iu;

function validateResolvedRecipeStep(step: BrowserRecipeStep, call: Readonly<Record<string, unknown>>, site?: string) {
  if (step.action === "navigate") assertRecipeUrl(requiredString(call, "url", 8_192), site);
  const request = optionalRecord(call, "request");
  if (request?.["fn"] !== undefined) validateBrowserEvaluateSource(requiredString(request, "fn", 64 * 1024));
  if (request?.["selector"] !== undefined && ["type", "click", "select"].includes(step.action)
    && credentialSelector.test(requiredString(request, "selector", 4_096))) {
    throw new Error("The resolved Browser recipe targets a credential-shaped field.");
  }
}

function validateUserRecipeSafety(recipe: BrowserRecipe): void {
  for (const [index, step] of recipe.steps.entries()) {
    if ((step.action === "evaluate" || step.action === "wait") && step.fn !== undefined) {
      validateBrowserEvaluateSource(step.fn);
    }
    if (step.action === "navigate" && step.url !== undefined) {
      const sample = step.url.replace(/\{\{\s*[\w-]+\s*(?:\|\s*[a-z]+\s*)?\}\}/gu, "sample");
      try {
        agentUrl(sample);
      } catch (error) {
        throw new Error(`Browser recipe step ${index} has an unsafe navigation URL: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if ((step.action === "type" || step.action === "click" || step.action === "select") && step.selector !== undefined) {
      if (credentialSelector.test(step.selector)) {
        throw new Error(`Browser recipe step ${index} targets a credential-shaped field.`);
      }
    }
  }

}

function validateSiteGuide(value: Readonly<Record<string, unknown>>): BrowserSiteGuide {
  const site = requiredString(value, "site", 256);
  const extra: Record<string, unknown> = {};
  const known = new Set(["site", "auth", "entry", "pages", "recipes", "notes"]);
  for (const [key, item] of Object.entries(value)) {
    if (!known.has(key)) extra[key] = sanitizePublicPayload(item, 0);
  }
  return {
    ...extra,
    site,
    ...(value["auth"] === undefined ? {} : { auth: requiredString(value, "auth", 1_024, true) }),
    ...(value["entry"] === undefined ? {} : { entry: stringRecord(requiredRecord(value, "entry"), 256, 8_192) }),
    ...(value["pages"] === undefined ? {} : {
      pages: Array.isArray(value["pages"]) ? value["pages"].map((item) => sanitizePublicPayload(item, 0)) : []
    }),
    ...(value["recipes"] === undefined ? {} : { recipes: requiredStringArray(value, "recipes", 256, 256) }),
    ...(value["notes"] === undefined ? {} : { notes: requiredString(value, "notes", 8_192, true) })
  };
}

function stringRecord(
  value: Readonly<Record<string, unknown>>,
  maximumKeyLength: number,
  maximumValueLength: number
): Readonly<Record<string, string>> {
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    output[requiredString({ key }, "key", maximumKeyLength)] = requiredString({ item }, "item", maximumValueLength);
  }
  return output;
}

function recipeSummary(recipe: BrowserRecipe | undefined, id: string): Readonly<Record<string, unknown>> {
  const publicAdapter = recipe === ARXIV_ADAPTER_RECIPE || recipe === STACK_OVERFLOW_ADAPTER_RECIPE || EXTRA_PUBLIC_BROWSER_ADAPTERS.some(adapter => adapter.recipe === recipe);
  return {
    id,
    description: recipe?.description,
    ...(publicAdapter ? { readOnly: true }
      : recipe?.access === undefined ? {} : { access: recipe.access }),
    ...(recipe?.validation === undefined ? {} : { state: recipe.validation.state }),
    inputs: Object.keys(recipe?.inputs ?? {}),
    ...(publicAdapter && recipe !== undefined ? { inputDetails: recipe.inputs } : {}),
    required: Object.entries(recipe?.inputs ?? {}).filter(([, spec]) => spec.required === true).map(([name]) => name),
    match: recipe?.match ?? []
  };
}

function recipeStepInput(
  step: BrowserRecipeStep,
  vars: Readonly<Record<string, unknown>>,
  routing: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const targetId = optionalString(routing, "targetId", 512);
  const profile = optionalString(routing, "profile", 256);
  const target = optionalEnum(routing, "target", ["sandbox", "host", "node"] as const);
  const node = optionalString(routing, "node", 512);
  const route = {
    ...(targetId === undefined ? {} : { targetId }),
    ...(profile === undefined ? {} : { profile }),
    ...(target === undefined ? {} : { target }),
    ...(node === undefined ? {} : { node })
  };
  switch (step.action) {
    case "navigate":
      if (step.url === undefined) throw new Error("Browser recipe navigate step requires url.");
      return { action: "navigate", url: interpolateRecipe(step.url, vars), ...route };
    case "click":
      if (step.selector === undefined) throw new Error("Browser recipe click step requires selector.");
      return { action: "act", request: { kind: "click", selector: interpolateRecipe(step.selector, vars), timeoutMs: step.timeoutMs }, ...route };
    case "type":
      if (step.selector === undefined || step.value === undefined) throw new Error("Browser recipe type step requires selector and value.");
      return { action: "act", request: { kind: "type", selector: interpolateRecipe(step.selector, vars), text: interpolateRecipe(step.value, vars), submit: step.submit, timeoutMs: step.timeoutMs }, ...route };
    case "select":
      if (step.selector === undefined || step.values === undefined) throw new Error("Browser recipe select step requires selector and values.");
      return { action: "act", request: { kind: "select", selector: interpolateRecipe(step.selector, vars), values: step.values.map((item) => interpolateRecipe(item, vars)), timeoutMs: step.timeoutMs }, ...route };
    case "wait":
      return { action: "act", request: {
        kind: "wait",
        selector: step.selector === undefined ? undefined : interpolateRecipe(step.selector, vars),
        url: step.url === undefined ? undefined : interpolateRecipe(step.url, vars),
        fn: step.fn === undefined ? undefined : interpolateRecipe(step.fn, vars),
        loadState: step.loadState,
        textGone: step.textGone === undefined ? undefined : interpolateRecipe(step.textGone, vars),
        timeoutMs: step.timeoutMs
      }, ...route };
    case "extract":
      if (step.extract === undefined) throw new Error("Browser recipe extract step requires extract spec.");
      return { action: "extract", extract: step.extract, timeoutMs: step.timeoutMs, ...route };
    case "evaluate":
      if (step.fn === undefined) throw new Error("Browser recipe evaluate step requires fn.");
      return { action: "act", request: { kind: "evaluate", fn: interpolateRecipe(step.fn, vars), timeoutMs: step.timeoutMs }, ...route };
    case "requests":
      return { action: "requests", filter: step.filter === undefined ? undefined : interpolateRecipe(step.filter, vars), ...route };
    case "responseBody":
      if (step.url === undefined) throw new Error("Browser recipe responseBody step requires url.");
      return { action: "responseBody", url: interpolateRecipe(step.url, vars), maxChars: step.maxChars, timeoutMs: step.timeoutMs, ...route };
  }
}

function recipeStepValue(step: BrowserRecipeStep, result: McpCallResult): unknown {
  const data = result.structuredContent?.["data"];
  if (step.action === "evaluate" && typeof data === "object" && data !== null && !Array.isArray(data) && "result" in data) {
    return (data as Readonly<Record<string, unknown>>)["result"];
  }
  return data ?? result.structuredContent;
}

function interpolateRecipe(template: string, vars: Readonly<Record<string, unknown>>): string {
  return template.replace(/\{\{\s*([\w-]+)\s*(?:\|\s*([a-z]+)\s*)?\}\}/gu, (_match, name: string, modifier?: string) => {
    if (!(name in vars)) throw new Error(`Browser recipe variable '${name}' is missing.`);
    const raw = vars[name];
    if (raw !== null && typeof raw === "object") throw new Error(`Browser recipe variable '${name}' must be scalar.`);
    const value = String(raw ?? "");
    if (modifier === undefined) return value;
    if (modifier === "url") return encodeURIComponent(value);
    if (modifier === "js") return value
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
      .replaceAll("\"", "\\\"")
      .replaceAll("`", "\\`")
      .replaceAll("$", "\\$")
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n");
    throw new Error(`Browser recipe interpolation modifier '${modifier}' is invalid.`);
  });
}

function resolveRecipeOutput(template: string, vars: Readonly<Record<string, unknown>>): unknown {
  const exact = template.match(/^\{\{\s*([\w-]+)\s*\}\}$/u);
  if (exact !== null) {
    const name = exact[1];
    if (name === undefined || !(name in vars)) throw new Error("Browser recipe output variable is missing.");
    return vars[name];
  }
  return interpolateRecipe(template, vars);
}

function delay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

function tool(
  name: string,
  description: string,
  inputSchema: Readonly<Record<string, unknown>>,
  requiresPermission: boolean
): McpToolDescriptor {
  return {
    serverId: BROWSER_BRIDGE_PROVIDER_ID,
    name,
    description,
    inputSchema,
    requiresPermission
  };
}

function assertKnownArguments(name: string, value: Readonly<Record<string, unknown>>): void {
  const descriptor = [...BROWSER_TOOLS, ...BROWSER_RUNTIME_TOOLS].find((candidate) => candidate.name === name);
  if (descriptor === undefined) throw new Error("Browser bridge tool is not available in this generation.");
  const properties = descriptor.inputSchema["properties"];
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    throw new Error("Browser bridge tool schema is invalid.");
  }
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      throw new Error(`Browser tool argument '${key}' is not allowed.`);
    }
  }
}

function publicTextResult(value: Readonly<Record<string, unknown>>, isError = false): McpCallResult {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > MAXIMUM_UNIFIED_RESULT_BYTES) {
    return {
      content: [{ type: "text", text: JSON.stringify({
        ok: false,
        errorCode: "RESULT_TOO_LARGE",
        data: { limit: MAXIMUM_UNIFIED_RESULT_BYTES, hint: "Narrow the requested catalog or result." }
      }) }],
      isError: true
    };
  }
  return { content: [{ type: "text", text: serialized }], isError };
}

function textResult(value: Readonly<Record<string, unknown>>): McpCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError: false
  };
}

function publicPage(page: BrowserPageState): Readonly<Record<string, unknown>> {
  return {
    id: page.id,
    url: sanitizeBrowserUrlForDisplay(page.url),
    title: redactModelText(page.title),
    state: page.state,
    ...(page.canGoBack === undefined ? {} : { canGoBack: page.canGoBack }),
    ...(page.canGoForward === undefined ? {} : { canGoForward: page.canGoForward })
  };
}

function publicTransfer(value: {
  readonly browserTransferId: string;
  readonly browserProviderId: string;
  readonly pageId: string;
  readonly toolCallId: string;
  readonly direction: number;
  readonly state: number;
  readonly blob?: { readonly blobId: string; readonly fileName: string; readonly mediaType: string; readonly byteSize: bigint; readonly sha256Hex: string };
  readonly artifact?: { readonly artifactId: string; readonly title: string };
  readonly error?: { readonly code: string; readonly message: string };
}): Readonly<Record<string, unknown>> {
  return {
    id: value.browserTransferId,
    provider_id: value.browserProviderId,
    page_id: value.pageId,
    tool_call_id: value.toolCallId,
    direction: value.direction,
    state: value.state,
    ...(value.blob === undefined ? {} : {
      blob: {
        id: value.blob.blobId,
        file_name: value.blob.fileName,
        media_type: value.blob.mediaType,
        byte_size: value.blob.byteSize.toString(10),
        sha256: value.blob.sha256Hex
      }
    }),
    ...(value.artifact === undefined ? {} : { artifact: { id: value.artifact.artifactId, title: value.artifact.title } }),
    ...(value.error === undefined ? {} : { error: { code: value.error.code, message: value.error.message } })
  };
}

function requiredString(
  value: Readonly<Record<string, unknown>>,
  key: string,
  maximumLength: number,
  allowEmpty = false
): string {
  const candidate = value[key];
  if (
    typeof candidate !== "string" ||
    candidate.length > maximumLength ||
    candidate.includes("\0") ||
    (!allowEmpty && candidate.trim() === "")
  ) throw new Error(`Browser tool argument '${key}' is invalid.`);
  return candidate;
}

function optionalString(value: Readonly<Record<string, unknown>>, key: string, maximumLength: number): string | undefined {
  return value[key] === undefined ? undefined : requiredString(value, key, maximumLength);
}

function requiredBoolean(value: Readonly<Record<string, unknown>>, key: string): boolean {
  const candidate = value[key];
  if (typeof candidate !== "boolean") throw new Error(`Browser tool argument '${key}' is invalid.`);
  return candidate;
}

function optionalBoolean(value: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  return value[key] === undefined ? undefined : requiredBoolean(value, key);
}

function requiredBoundedNumber(
  value: Readonly<Record<string, unknown>>,
  key: string,
  maximumMagnitude: number
): number {
  const candidate = value[key];
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || Math.abs(candidate) > maximumMagnitude) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  return candidate;
}

function requiredInteger(
  value: Readonly<Record<string, unknown>>,
  key: string,
  minimum: number,
  maximum: number
): number {
  const candidate = value[key];
  if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < minimum || candidate > maximum) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  return candidate;
}

function optionalInteger(
  value: Readonly<Record<string, unknown>>,
  key: string,
  minimum: number,
  maximum: number
): number | undefined {
  return value[key] === undefined ? undefined : requiredInteger(value, key, minimum, maximum);
}

function agentSelector(value: Readonly<Record<string, unknown>>): string {
  return requiredString(value, "selector", 4_096);
}

function agentWritableSelector(value: Readonly<Record<string, unknown>>): string {
  const selector = agentSelector(value);
  if (/(?:password|passwd|secret|token|api[-_]?key|credential)/iu.test(selector)) {
    throw new Error("Credential fields require human browser takeover and cannot be filled from model-visible arguments.");
  }
  return selector;
}

function agentKey(value: Readonly<Record<string, unknown>>): string {
  const key = requiredString(value, "key", 64);
  if (key.includes("+")) throw new Error("Browser key modifiers must be supplied separately.");
  return key;
}

function optionalModifiers(
  value: Readonly<Record<string, unknown>>,
  key: string
): readonly BrowserKeyModifier[] | undefined {
  const candidate = value[key];
  if (candidate === undefined) return undefined;
  if (!Array.isArray(candidate) || candidate.length > 4) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  const accepted: readonly BrowserKeyModifier[] = ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"];
  const modifiers = candidate.map((item) => {
    if (typeof item !== "string" || !accepted.includes(item as BrowserKeyModifier)) {
      throw new Error(`Browser tool argument '${key}' is invalid.`);
    }
    return item as BrowserKeyModifier;
  });
  if (new Set(modifiers).size !== modifiers.length) {
    throw new Error(`Browser tool argument '${key}' is invalid.`);
  }
  return modifiers;
}

function boundedInlineBytes(value: Uint8Array, label: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > MAXIMUM_INLINE_BINARY_BYTES) {
    throw new Error(`${label} exceeds the bridge inline result limit.`);
  }
  return value;
}

function publicConsoleMessage(value: BrowserConsoleMessageSnapshot): Readonly<Record<string, unknown>> {
  return {
    sequence: publicDiagnosticInteger(value.sequence),
    at: publicDiagnosticInteger(value.at),
    level: diagnosticLabel(value.level, "log"),
    text: redactDiagnosticText(value.text)
  };
}

function publicHttpRequestSummary(value: BrowserHttpRequestSummary): Readonly<Record<string, unknown>> {
  return {
    sequence: publicDiagnosticInteger(value.sequence),
    at: publicDiagnosticInteger(value.at),
    method: diagnosticLabel(typeof value.method === "string" ? value.method.toUpperCase() : "", "OTHER"),
    url: sanitizeBrowserUrlForDisplay(value.url),
    resource_type: diagnosticLabel(value.resourceType, "other"),
    navigation: value.navigation === true
  };
}

function publicDiagnosticInteger(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function diagnosticLabel(value: string, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const safe = value.slice(0, 32).replace(/[^A-Za-z0-9_-]/gu, "_");
  return safe === "" ? fallback : safe;
}

function redactDiagnosticText(value: string): string {
  if (typeof value !== "string") return "";
  let safe = value.slice(0, 16_384).replaceAll("\0", "");
  safe = safe.replace(/https?:\/\/[^\s<>"']+/giu, (candidate) => sanitizeBrowserUrlForDisplay(candidate));
  safe = safe.replace(
    /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*[^\r\n]*/giu,
    "[redacted header]"
  );
  safe = safe.replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted authorization]");
  safe = safe.replace(
    /(["']?)(?:access[_-]?token|api[_-]?key|auth|credential|jwt|password|secret|session|signature|token)\1\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/giu,
    "credential=[redacted]"
  );
  safe = safe.replace(/[A-Za-z0-9._~+/=-]{32,}/gu, "[redacted]");
  return safe.length <= 4_096 ? safe : `${safe.slice(0, 4_095)}…`;
}

function agentUrl(value: string): string {
  const normalized = validateWebUrl(value);
  if (sanitizeBrowserUrlForDisplay(normalized) !== normalized) {
    throw new Error("Browser navigation URLs containing fragments or credential-shaped query values require human takeover.");
  }
  return normalized;
}

function parseCdpCommands(raw: unknown): BrowserCdpCommand[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
    throw new Error("cdp requires 1 to 20 command objects.");
  }
  return raw.map((item, index) => {
    if (!isRecord(item)) throw new Error(`cdp command ${index} must be an object.`);
    assertObjectArguments(item, cdpCommandSchema, `Browser cdp command ${index}`);
    const method = requiredString(item, "method", 128);
    const params = optionalRecord(item, "params");
    return params === undefined ? { method } : { method, params };
  });
}

function extractResultTargetId(data: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!data) return undefined;
  if (typeof data["targetId"] === "string" && data["targetId"].length > 0) return data["targetId"];
  const tab = isRecord(data["tab"]) ? data["tab"] : undefined;
  if (typeof tab?.["id"] === "string" && tab["id"].length > 0) return tab["id"];
  const page = isRecord(data["page"]) ? data["page"] : undefined;
  if (typeof page?.["id"] === "string" && page["id"].length > 0) return page["id"];
  return undefined;
}

function trimSnapshotText(
  snapshot: string,
  maxChars: number
): { readonly text: string; readonly truncated: boolean; readonly originalChars: number } {
  if (snapshot.length <= maxChars) return { text: snapshot, truncated: false, originalChars: snapshot.length };
  const prefix = snapshot.slice(0, maxChars);
  const newline = prefix.lastIndexOf("\n");
  return {
    text: newline >= 0 ? prefix.slice(0, newline) : prefix,
    truncated: true,
    originalChars: snapshot.length
  };
}


function parseLoginWallProbe(value: unknown): BrowserLoginWallInfo | null {
  if (!isRecord(value)) return null;
  const hasPassword = value["password"] === true;
  const hasCode = value["code"] === true;
  if (!hasPassword && !hasCode) return null;
  const fields: ("password" | "one-time-code")[] = [];
  if (hasPassword) fields.push("password");
  if (hasCode) fields.push("one-time-code");
  return { fields, hint: LOGIN_WALL_HINT };
}

function extractSameSiteHostname(url: string | undefined): string | undefined {
  if (typeof url !== "string" || url.length === 0) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.hostname.toLocaleLowerCase("en-US");
  } catch {
    return undefined;
  }
}

function buildSameSiteHint(tabs: readonly SameSiteTabSummary[]): string {
  if (tabs.some((tab) => tab.owner === "user")) {
    return "This site already has open tabs. Tabs with owner:\"user\" belong to the user: do not click, type, or navigate on them. When you need that account or page location, navigate your newly opened tab to that URL. Tabs with owner:\"joko\" can be reused directly, and you may close the newly opened tab if it is unneeded.";
  }
  return "This site already has open tabs (often already signed into the right account and location): prefer continuing on them rather than starting over from the home page, and close the newly opened tab if it is unneeded.";
}
