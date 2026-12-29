import { extname, posix } from "node:path";
import {
  EXTENSION_APPEARANCE_FIELDS, isExtensionAppearanceAssetId, type ExtensionAppearanceField, type ExtensionAppearanceResourceKind,
  isExtensionComposerAccept, type ExtensionComposerAccept, isExtensionHostUiId, isExtensionHostUiPosition, parseExtensionHostUiShortcut, parseMailReader, validExtensionCategory,
  type ExtensionHostUiPlacement, type ExtensionHostUiPosition, type MailReaderDeclaration, parsePluginSettingFields, type PluginSettingField
} from "@joko/contracts";
import { extensionIconFormat } from "./extension-listing.js";
import { extensionNetworkHostMatches, parseExtensionNetwork, type ExtensionNetworkDeclaration } from "./extension-cards/network-manifest.js";
import { uiToolUri, validateCspDomains } from "./mcp-apps/protocol.js";

export const EXTENSION_MAIN_VIEW_ICONS = [
  "activity",
  "box",
  "code",
  "file-text",
  "globe",
  "layout",
  "search",
  "sparkles",
  "terminal",
  "tool"
] as const;

export type ExtensionMainViewIcon = typeof EXTENSION_MAIN_VIEW_ICONS[number];

export interface ExtensionMainViewDescriptor {
  /** Package-relative HTML entry. */
  readonly html: string;
  readonly assetRoot?: string;
  readonly title?: string;
  readonly icon?: ExtensionMainViewIcon;
  readonly open?: "page" | "sidebar" | "window";
  readonly side?: "left" | "right" | "top" | "bottom";
  readonly multiple?: true;
}

export interface ExtensionTaskViewDescriptor {
  readonly html: string;
  readonly assetRoot?: string;
  readonly title?: string;
}

export interface ExtensionHostUiView extends ExtensionTaskViewDescriptor {
  readonly id: string;
  readonly title: string;
  readonly scope: "global" | "task";
}

export interface ExtensionHostUiContribution {
  readonly id: string;
  readonly title: string;
  readonly position: ExtensionHostUiPosition;
  readonly kind?: "status" | "select" | "button";
  readonly presentation?: "popover";
  readonly remoteSessions?: true;
  readonly liveStatus?: true;
  readonly view?: string;
  readonly tool?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly dynamicItems?: true;
  readonly messageAccess?: import("@joko/contracts").ExtensionMessagePermission;
  readonly icon?: string;
  readonly iconOnly?: true;
  readonly trigger?: "/" | "@";
  readonly accept?: ExtensionComposerAccept;
  readonly visible?: boolean;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly match?: { readonly roles?: readonly string[]; readonly tools?: readonly string[]; readonly plugins?: readonly string[] };
  readonly inline?: true;
}

export interface ExtensionComposerPet {
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly overhang: number;
  readonly hitArea?: readonly { readonly x: number; readonly y: number }[];
  readonly menu?: readonly { readonly id: string; readonly title: string }[];
}

export interface ExtensionAppearanceAsset {
  readonly id: string;
  readonly kind: ExtensionAppearanceResourceKind;
  readonly path: string;
}

export interface ExtensionHostUiDescriptor {
  readonly settings?: readonly PluginSettingField[];
  readonly capabilities?: readonly ("context" | "draft" | "visibility" | "appearance" | "history")[];
  readonly appearance?: { readonly fields: readonly ExtensionAppearanceField[]; readonly resources?: readonly ExtensionAppearanceAsset[] };
  readonly views: readonly ExtensionHostUiView[];
  readonly contributions: readonly ExtensionHostUiContribution[];
  readonly commands?: readonly ExtensionHostUiCommand[];
  readonly composerPet?: ExtensionComposerPet;
}

interface ExtensionHostUiCommand {
  readonly id: string;
  readonly title: string;
  readonly view?: string;
  readonly tool?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly shortcut?: string;
}

export type { ExtensionHostUiPlacement };

export function extensionHostUiView(hostUi: ExtensionHostUiDescriptor | undefined, placement: ExtensionHostUiPlacement): ExtensionHostUiView | undefined {
  if (placement.kind === "page") return undefined; // Only the stored page binding resolves a page ID.
  if (placement.kind === "contribution" && placement.messageView) {
    const control = hostUi?.contributions.find(item => item.id === placement.id);
    if (!control?.messageAccess || control.messageAccess === "read" || control.visible === false) return;
    return hostUi?.views.find(view => view.scope === "task" && view.id === placement.messageView!.viewId);
  }
  const viewId = placement.kind === "composerPet"
    ? hostUi?.composerPet?.view
    : (placement.kind === "command" ? hostUi?.commands : hostUi?.contributions)?.find(item => item.id === placement.id)?.view;
  return hostUi?.views.find(view => view.id === viewId);
}

export interface ExtensionLibraryDescriptor {
  readonly schemaVersion: 1;
}

export interface ExtensionSettingsDescriptor {
  readonly html: string;
  readonly mobileHtml?: string;
  readonly assetRoot?: string;
  readonly title?: string;
  readonly height?: number;
}

export interface ExtensionRoutineEventsDescriptor {
  readonly html: string;
  readonly events: readonly { readonly type: string; readonly name: string; readonly fields: readonly string[] }[];
}

export interface ExtensionTaskEngineDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly protocol: string;
  /** Inspected package-relative Node entry, separate from the Pi extension. */
  readonly entry: string;
  /** The packaged engine disables model-machine file and shell tools in this mode. */
  readonly remoteWorkspace?: true;
  /** The engine additionally isolates the model-machine user's personal configuration. */
  readonly guestWorkspace?: true;
  /** The engine disables built-in file/shell tools and uses only host-provided application MCP tools. */
  readonly hostToolsOnly?: true;
  /** Optional user-selected local chat account. No endpoint or secret in a package. */
  readonly byokModel?: "anthropic-messages";
  readonly accountWorker?: ExtensionEngineAccountWorker;
}

export interface ExtensionEngineAccountWorker {
  readonly entry: string;
  readonly reportsUsage?: true;
  /** An empty list reports only the original login's identity. */
  readonly methods?: readonly {
    readonly id: string;
    readonly label: string;
    readonly kind: "browser" | "secret";
    readonly secretLabel?: string;
  }[];
}

export const EXTENSION_NODE_PERMISSION_ID = "runtime-node-worker";

export const BROWSER_PAGE_CONTROL_PERMISSION_ID = "runtime-browser-page-control";
export interface BrowserPageControlDeclaration {
  readonly pageControl: true;
  readonly extensionIds: readonly string[];
  readonly nativeHost: { readonly name: string; readonly binary: string };
}

export interface ExtensionNodeDescriptor {
  readonly entry: string;
  readonly methods: readonly string[];
}

const MESSAGE_SUBSCRIPTION_TOPICS = ["turn", "session"] as const;
const MESSAGE_SUBSCRIPTION_HOOKS = ["will-user-message", "will-assistant-message", "will-search-memory"] as const;

export type ExtensionMessageTopic = typeof MESSAGE_SUBSCRIPTION_TOPICS[number];
export type ExtensionMessageHook = Exclude<typeof MESSAGE_SUBSCRIPTION_HOOKS[number], "will-search-memory">;

export interface ExtensionMessageSubscription {
  readonly topics: readonly ExtensionMessageTopic[];
  readonly hooks: readonly (typeof MESSAGE_SUBSCRIPTION_HOOKS[number])[];
}

export type ExtensionRecommendationLocale = "en" | "zh-CN";

export interface ExtensionRecommendationTranslation {
  readonly label: string;
  readonly prompt: string;
}

/** Optional author content. It is never executable authority or a model
 * system instruction; command only names an exact runtime command to verify. */
export interface ExtensionRecommendationDescriptor {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly command?: string;
  readonly locales?: Readonly<Partial<Record<ExtensionRecommendationLocale, ExtensionRecommendationTranslation>>>;
}

export interface ExtensionSurfaceBinding {
  readonly icon?: string;
  readonly marketCategory?: string;
  /** Exact package-relative runtime Extension entry. */
  readonly entry: string;
  readonly form?: true;
  readonly mainView?: ExtensionMainViewDescriptor;
  readonly taskView?: ExtensionTaskViewDescriptor;
  readonly hostUi?: ExtensionHostUiDescriptor;
  readonly settings?: ExtensionSettingsDescriptor;
  readonly library?: ExtensionLibraryDescriptor;
  readonly routineEvents?: ExtensionRoutineEventsDescriptor;
  readonly runtime?: ExtensionRuntimeDescriptor;
  readonly taskEngines?: readonly ExtensionTaskEngineDescriptor[];
  readonly recommendations?: readonly ExtensionRecommendationDescriptor[];
}

const EXTENSION_SUFFIXES = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const ICONS = new Set<string>(EXTENSION_MAIN_VIEW_ICONS);
const MAXIMUM_SURFACES = 256;
const MAXIMUM_PATH_CHARACTERS = 2_048;
const MAXIMUM_TITLE_CHARACTERS = 80;
const MAXIMUM_RECOMMENDATIONS = 24;
const MAXIMUM_RECOMMENDATIONS_BYTES = 64 * 1_024;
const MAXIMUM_RECOMMENDATION_LABEL_CHARACTERS = 120;
const MAXIMUM_RECOMMENDATION_PROMPT_CHARACTERS = 8_000;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_RECOMMENDATION_LABEL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
// Prompts may contain horizontal tabs and newlines, but no other control or
// bidirectional formatting characters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_RECOMMENDATION_PROMPT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const PORTABLE_COMPONENT = /^(?![. ]+$)[A-Za-z0-9@][A-Za-z0-9@._+ -]*$/u;
const RECOMMENDATION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const COMMAND_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const RECOMMENDATION_LOCALES = new Set<ExtensionRecommendationLocale>(["en", "zh-CN"]);

/**
 * Parses the only current-v1 Joko Extension surface declaration. The caller
 * supplies an independently enumerated package tree so declarations cannot
 * invent runtime entries or HTML outside the inspected package generation.
 */
export function parseExtensionSurfaceManifest(
  packageManifest: Readonly<Record<string, unknown>>,
  extensionEntries: readonly string[],
  regularFiles: readonly string[]
): readonly ExtensionSurfaceBinding[] {
  if (packageManifest.joko === undefined) return [];
  const joko = requirePlainObject(packageManifest.joko, "package.json joko field");
  requireExactKeys(joko, ["extensionSurfaces"], ["extensionSurfaces"], "package.json joko field");
  const surfaces = requirePlainObject(joko.extensionSurfaces, "Extension surface manifest");
  requireExactKeys(surfaces, ["schemaVersion", "extensions"], ["schemaVersion", "extensions"], "Extension surface manifest");
  if (surfaces.schemaVersion !== 1) throw new Error("Extension surface manifest schemaVersion must be 1.");
  if (!Array.isArray(surfaces.extensions) || surfaces.extensions.length === 0 || surfaces.extensions.length > MAXIMUM_SURFACES) {
    throw new Error(`Extension surface manifest must declare between 1 and ${MAXIMUM_SURFACES} extensions.`);
  }

  const discoveredEntries = new Set(extensionEntries.map((entry) => normalizeKnownPath(entry, "Discovered Extension entry")));
  const discoveredFiles = new Set(regularFiles.map((entry) => normalizeKnownPath(entry, "Discovered package file")));
  const seenEntries = new Set<string>();
  const result: ExtensionSurfaceBinding[] = [];
  for (const rawBinding of surfaces.extensions) {
    const binding = requirePlainObject(rawBinding, "Extension surface declaration");
    requireExactKeys(binding, ["entry", "mainView", "taskView", "hostUi", "settings", "library", "routineEvents", "runtime", "recommendations", "taskEngines", "form", "icon", "marketCategory"], ["entry"], "Extension surface declaration");
    const icon = binding.icon === undefined ? undefined : requirePortablePath(binding.icon, "Extension icon");
    if (icon !== undefined && (!extensionIconFormat(icon) || !discoveredFiles.has(icon))) {
      throw new Error("Extension icon must name an inspected PNG, JPEG, GIF or WebP file.");
    }
    if (binding.marketCategory !== undefined && !validExtensionCategory(binding.marketCategory)) {
      throw new Error("Extension market category is invalid.");
    }
    if (binding.form !== undefined && binding.form !== true) throw new Error("Extension form permission must be true when declared.");
    const entry = requirePortablePath(binding.entry, "Extension surface entry");
    if (!EXTENSION_SUFFIXES.has(extname(entry).toLowerCase())) throw new Error("Extension surface entry has an unsupported file type.");
    if (!discoveredEntries.has(entry)) throw new Error("Extension surface entry does not exactly match a discovered Extension.");
    if (seenEntries.has(entry)) throw new Error("Extension surface entry is declared more than once.");
    seenEntries.add(entry);

    if (icon === undefined && binding.marketCategory === undefined && binding.mainView === undefined && binding.taskView === undefined && binding.hostUi === undefined && binding.settings === undefined && binding.library === undefined && binding.routineEvents === undefined && binding.runtime === undefined && binding.recommendations === undefined && binding.taskEngines === undefined) {
      throw new Error("Extension surface declaration must advertise at least one current capability.");
    }
    let mainView: ExtensionMainViewDescriptor | undefined;
    if (binding.mainView !== undefined) {
      const rawMainView = requirePlainObject(binding.mainView, "Extension main view");
      requireExactKeys(rawMainView, ["html", "assetRoot", "title", "icon", "open", "side", "multiple"], ["html"], "Extension main view");
      const placement = parseMainViewPlacement(rawMainView);
      const html = requirePortablePath(rawMainView.html, "Extension main-view HTML");
      if (extname(html) !== ".html" || posix.dirname(html) === ".") {
        throw new Error("Extension main-view HTML must be a lowercase .html file in a self-contained directory.");
      }
      if (!discoveredFiles.has(html)) throw new Error("Extension main-view HTML is not an inspected regular package file.");
      const assetRoot = parseOptionalAssetRoot(rawMainView.assetRoot, [html], "Extension main-view");
      const title = rawMainView.title === undefined ? undefined : requireTitle(rawMainView.title);
      const icon = rawMainView.icon === undefined ? undefined : requireIcon(rawMainView.icon);
      mainView = {
        html,
        ...(assetRoot === undefined ? {} : { assetRoot }),
        ...placement,
        ...(title === undefined ? {} : { title }),
        ...(icon === undefined ? {} : { icon })
      };
    }
    const taskView = binding.taskView === undefined ? undefined : parseExtensionTaskView(binding.taskView);
    if (taskView && !discoveredFiles.has(taskView.html)) throw new Error("Extension task-view HTML is not an inspected regular package file.");
    const hostUi = binding.hostUi === undefined ? undefined : parseExtensionHostUi(binding.hostUi);
    if (hostUi?.views.some(view => !discoveredFiles.has(view.html))) {
      throw new Error("Extension host view HTML is not an inspected regular package file.");
    }
    if (hostUi?.appearance?.resources?.some(asset => !discoveredFiles.has(asset.path))) {
      throw new Error("Extension appearance resource is not an inspected regular package file.");
    }
    const settings = binding.settings === undefined ? undefined : parseExtensionSettings(binding.settings);
    if (settings && (!discoveredFiles.has(settings.html) || settings.mobileHtml !== undefined && !discoveredFiles.has(settings.mobileHtml))) {
      throw new Error("Extension settings HTML is not an inspected regular package file.");
    }
    let library: ExtensionLibraryDescriptor | undefined;
    if (binding.library !== undefined) {
      const rawLibrary = requirePlainObject(binding.library, "Extension Library declaration");
      requireExactKeys(rawLibrary, ["schemaVersion"], ["schemaVersion"], "Extension Library declaration");
      if (rawLibrary.schemaVersion !== 1) throw new Error("Extension Library schemaVersion must be 1.");
      library = { schemaVersion: 1 };
    }
    const recommendations = binding.recommendations === undefined
      ? undefined
      : validateExtensionRecommendations(binding.recommendations).items;
    const routineEvents = binding.routineEvents === undefined ? undefined : parseExtensionRoutineEvents(binding.routineEvents);
    const rawRuntime = binding.runtime === undefined ? undefined : requirePlainObject(binding.runtime, "Extension runtime");
    if (rawRuntime?.form !== undefined) throw new Error("Declare form on the extension surface.");
    const runtime = rawRuntime === undefined ? undefined : parseExtensionRuntime({ ...rawRuntime, ...(binding.form ? { form: true } : {}) }, taskView !== undefined);
    if (hostUi && !hostUi.contributions.length && !hostUi.commands?.length && !hostUi.settings?.length && !hostUi.composerPet && !runtime?.tasks)
      throw new Error("Independent plugin task pages require task management.");
    if (!runtime && hostUi?.contributions.some(item => item.liveStatus))
      throw new Error("Live status controls require a runtime on the same inspected extension.");
    for (const action of [...hostUi?.commands ?? [], ...hostUi?.contributions ?? []]) {
      if (action.tool && (!runtime?.tools.some(tool => tool.name === action.tool) || !hostActionVisible(runtime, action.tool)))
        throw new Error("Extension host actions require a tool declared on the same inspected extension.");
    }
    const taskEngines = binding.taskEngines === undefined ? undefined : parseExtensionTaskEngines(binding.taskEngines);
    if (taskEngines?.some(engine => discoveredEntries.has(engine.entry) || !discoveredFiles.has(engine.entry))) {
      throw new Error("Task engines must use inspected Node files separate from the package's Pi extensions.");
    }
    for (const engine of taskEngines ?? []) {
      const worker = engine.accountWorker?.entry;
      if (worker && (!discoveredFiles.has(worker) || discoveredEntries.has(worker) || taskEngines!.some(item => item.entry === worker))) {
        throw new Error("The engine account worker must be a separate inspected Node entry.");
      }
    }
    if (runtime?.browserExtension) {
      const prefix = runtime.browserExtension.nativeHost.binary + "/";
      if (![...discoveredFiles].some(file => file.startsWith(prefix)
        && /^(?:(?:linux|darwin)-(?:x64|arm64)\/joko-browser-native|win32-(?:x64|arm64)\/joko-browser-native\.exe)$/u.test(file.slice(prefix.length)))) {
        throw new Error("Browser page control requires a packaged native messaging host.");
      }
    }
    const nodeEntry = runtime?.node?.entry;
    if (nodeEntry !== undefined && (discoveredEntries.has(nodeEntry) || !discoveredFiles.has(nodeEntry)
      || taskEngines?.some(engine => engine.entry === nodeEntry))) throw new Error("Extension Node worker must name a separate packaged file.");
    if (runtime && !discoveredFiles.has(runtime.html)) throw new Error("Extension runtime HTML is not an inspected regular package file.");
    for (const resource of runtime?.mcpApps?.ui.resources ?? []) {
      if (!discoveredFiles.has(resource.file)) throw new Error("Extension App HTML is not an inspected regular package file.");
    }
    if (routineEvents && !discoveredFiles.has(routineEvents.html)) throw new Error("Routine publisher HTML is not an inspected regular package file.");
    result.push({
      entry,
      ...(icon === undefined ? {} : { icon }),
      ...(binding.marketCategory === undefined ? {} : { marketCategory: binding.marketCategory }),
      ...(binding.form === true ? { form: true } : {}),
      ...(mainView === undefined ? {} : { mainView }),
      ...(taskView === undefined ? {} : { taskView }),
      ...(hostUi === undefined ? {} : { hostUi }),
      ...(settings === undefined ? {} : { settings }),
      ...(library === undefined ? {} : { library }),
      ...(routineEvents === undefined ? {} : { routineEvents }),
      ...(runtime === undefined ? {} : { runtime }),
      ...(taskEngines === undefined ? {} : { taskEngines }),
      ...(recommendations === undefined ? {} : { recommendations })
    });
  }
  return result;
}

export function parseExtensionTaskEngines(value: unknown): readonly ExtensionTaskEngineDescriptor[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) {
    throw new Error("An Extension can declare one to four task engines.");
  }
  const engines = value.map(item => {
    const engine = requirePlainObject(item, "Extension task engine");
    requireExactKeys(engine, ["id", "name", "description", "protocol", "entry", "accountWorker", "remoteWorkspace", "guestWorkspace", "hostToolsOnly", "byokModel"], ["id", "name", "protocol", "entry"], "Extension task engine");
    if (engine.byokModel !== undefined && (engine.protocol !== "acp" || engine.byokModel !== "anthropic-messages")) {
      throw new Error("Unsupported task engine model relay protocol.");
    }
    const { id, name, description, protocol } = engine;
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/u.test(id) ||
      typeof name !== "string" || name.trim() !== name || name.length === 0 || name.length > 64 || FORBIDDEN_TEXT.test(name) ||
      (description !== undefined && (typeof description !== "string" || description.trim() !== description ||
        description.length === 0 || description.length > 200 || FORBIDDEN_TEXT.test(description))) ||
      typeof protocol !== "string" || !/^[a-z][a-z0-9._/-]{0,63}$/u.test(protocol)) {
      throw new Error("Task engine identity or description is invalid.");
    }
    const entry = requirePortablePath(engine.entry, "Extension task engine entry");
    if (!/\.(?:js|mjs|cjs)$/u.test(entry)) throw new Error("Task engines require a packaged JavaScript entry.");
    if (engine.remoteWorkspace !== undefined && engine.remoteWorkspace !== true ||
      engine.guestWorkspace !== undefined && (engine.guestWorkspace !== true || engine.remoteWorkspace !== true) ||
      engine.hostToolsOnly !== undefined && (engine.hostToolsOnly !== true || engine.remoteWorkspace !== true || engine.guestWorkspace !== true)) {
      throw new Error("The task engine's virtual workspace declaration is invalid.");
    }
    const accountWorker = engine.accountWorker === undefined ? undefined : parseAccountWorker(engine.accountWorker);
    return { id, name, protocol, entry, ...(description === undefined ? {} : { description }), ...(accountWorker ? { accountWorker } : {}),
      ...(engine.byokModel === "anthropic-messages" ? { byokModel: "anthropic-messages" as const } : {}),
      ...(engine.remoteWorkspace === true ? { remoteWorkspace: true as const } : {}),
      ...(engine.guestWorkspace === true ? { guestWorkspace: true as const } : {}),
      ...(engine.hostToolsOnly === true ? { hostToolsOnly: true as const } : {}) };
  });
  if (new Set(engines.map(engine => engine.id)).size !== engines.length) {
    throw new Error("Extension task engine IDs must be unique.");
  }
  return engines;
}

function parseAccountWorker(value: unknown): ExtensionEngineAccountWorker {
  const raw = requirePlainObject(value, "Task engine account worker");
  requireExactKeys(raw, ["entry", "reportsUsage", "methods"], ["entry"], "Task engine account worker");
  const entry = requirePortablePath(raw.entry, "Task engine account entry");
  if (!/\.(?:js|mjs|cjs)$/u.test(entry) || raw.reportsUsage !== undefined && raw.reportsUsage !== true
    || raw.methods === undefined && !raw.reportsUsage) throw new Error("Invalid task engine account worker capabilities.");
  if (raw.methods === undefined) return { entry, reportsUsage: true };
  if (!Array.isArray(raw.methods) || raw.methods.length > 4) throw new Error("Invalid task engine account methods.");
  const label = (text: unknown): text is string => typeof text === "string" && text.length > 0 && text.length <= 64 && text.trim() === text && !FORBIDDEN_TEXT.test(text);
  const methods: Array<NonNullable<ExtensionEngineAccountWorker["methods"]>[number]> = [];
  for (const item of raw.methods) {
    const method = requirePlainObject(item, "Task engine sign-in method");
    requireExactKeys(method, ["id", "label", "kind", "secretLabel"], ["id", "label", "kind"], "Task engine sign-in method");
    if (typeof method.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(method.id) || !label(method.label)
      || typeof method.kind !== "string" || method.secretLabel !== undefined && !label(method.secretLabel)) throw new Error("Invalid task engine sign-in method.");
    if (methods.some(existing => existing.id === method.id)) throw new Error("Task engine sign-in methods must be unique.");
    if (method.kind === "browser" || method.kind === "secret") {
      methods.push({ id: method.id, kind: method.kind, label: method.label, ...(method.kind !== "secret" || method.secretLabel === undefined ? {} : { secretLabel: method.secretLabel }) });
    }
  }
  return { entry, methods, ...(raw.reportsUsage === true ? { reportsUsage: true } : {}) };
}

export function parseExtensionRuntime(value: unknown, taskViewAvailable = false): ExtensionRuntimeDescriptor {
  const raw = requirePlainObject(value, "Extension runtime");
  requireExactKeys(raw, ["html", "tools", "card", "mail", "mailReader", "agent", "network", "node", "browserExtension", "tasks", "targets", "text", "showTaskPreferences", "deviceSync", "usage", "pick", "image", "subscribe", "form", "mcpApps", "liveScreens"], ["html", "tools"], "Extension runtime");
  if (raw.form !== undefined && raw.form !== true) throw new Error("Extension form permission is invalid.");
  if (raw.liveScreens !== undefined && raw.liveScreens !== true) throw new Error("Extension live-screen permission is invalid.");
  const html = requirePortablePath(raw.html, "Extension runtime HTML");
  if (extname(html) !== ".html" || posix.dirname(html) === ".") throw new Error("Extension runtime HTML must be in a self-contained directory.");
  const subscribe = raw.subscribe === undefined ? undefined : parseMessageSubscription(raw.subscribe);
  if (!Array.isArray(raw.tools) || raw.tools.length > 64 || raw.tools.length === 0 && !taskViewAvailable && raw.tasks === undefined && raw.text === undefined && raw.deviceSync === undefined && raw.usage !== true && raw.pick === undefined && raw.image === undefined && subscribe === undefined && !raw.form && !raw.liveScreens) throw new Error("Extension runtime must declare a tool or a supported capability.");
  const tools = raw.tools.map(item => {
    const tool = requirePlainObject(item, "Extension tool");
    requireExactKeys(tool, ["name", "description", "inputSchema", "readOnly"], ["name", "description", "inputSchema"], "Extension tool");
    if (typeof tool.name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/u.test(tool.name)
      || typeof tool.description !== "string" || !tool.description.trim() || tool.description.length > 8000
      || tool.readOnly !== undefined && typeof tool.readOnly !== "boolean") throw new Error("Extension tool declaration is invalid.");
    const inputSchema = requirePlainObject(tool.inputSchema, "Extension tool schema");
    if (inputSchema.type !== "object" || Buffer.byteLength(JSON.stringify(inputSchema)) > 64 * 1024) throw new Error("Extension tool schema is invalid.");
    return { name: tool.name, description: tool.description, inputSchema: structuredClone(inputSchema), readOnly: tool.readOnly === true };
  });
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Extension tool names must be unique.");
  let card: ExtensionRuntimeDescriptor["card"];
  if (raw.card !== undefined) {
    const declaration = requirePlainObject(raw.card, "Extension card");
    requireExactKeys(declaration, ["externalLinks", "mobilePreview"], [], "Extension card");
    if (declaration.externalLinks !== undefined && declaration.externalLinks !== true) throw new Error("External links capability must be true when present.");
    if (declaration.mobilePreview !== undefined && declaration.mobilePreview !== true) throw new Error("Mobile preview capability must be true when present.");
    card = { ...(declaration.externalLinks === true && { externalLinks: true }), ...(declaration.mobilePreview === true && { mobilePreview: true }) };
  }
  if (raw.mail !== undefined && raw.mail !== true) throw new Error("Extension mail capability must be true when present.");
  if (raw.agent !== undefined && raw.agent !== true) throw new Error("Extension task continuation capability must be true when present.");
  if (raw.deviceSync !== undefined && raw.deviceSync !== true) throw new Error("Extension device sync capability must be true when present.");
  if (raw.usage !== undefined && raw.usage !== true) throw new Error("Extension usage capability must be true when present.");
  if (raw.pick !== undefined && raw.pick !== true) throw new Error("Extension directory selection capability must be true when present.");
  if (raw.image !== undefined && (!Array.isArray(raw.image) || raw.image.length !== 1 || raw.image[0] !== "generate")) {
    throw new Error("Extension image model access requires the generate declaration.");
  }
  if (raw.targets !== undefined && (raw.targets !== true || raw.tasks === undefined)) throw new Error("Extension targets require managed tasks and an explicit targets declaration.");
  const mailReader = raw.mailReader === undefined ? undefined : parseMailReader(raw.mailReader);
  if (mailReader === null || mailReader && (raw.mail !== true || !tools.some(tool => tool.name === mailReader.tool))) throw new Error("Mail reader must name a declared tool and mail capability.");
  const network = raw.network === undefined ? undefined : parseExtensionNetwork(raw.network);
  const node = raw.node === undefined ? undefined : parseExtensionNode(raw.node);
  const browserExtension = raw.browserExtension === undefined ? undefined : parseBrowserPageControl(raw.browserExtension);
  if (browserExtension && !node) throw new Error("Browser page control requires a declared Node worker.");
  if (node && tools.length === 0) throw new Error("Extension Node workers require a declared runtime tool.");
  let tasks: ExtensionRuntimeDescriptor["tasks"];
  if (raw.tasks !== undefined) {
    const value = requirePlainObject(raw.tasks, "Extension managed tasks");
    requireExactKeys(value, ["hidden"], [], "Extension managed tasks");
    if (value.hidden !== undefined && value.hidden !== true) throw new Error("Hidden tasks capability must be true when declared.");
    tasks = value.hidden === true ? { hidden: true } : {};
  }
  let text: ExtensionRuntimeDescriptor["text"];
  if (raw.text !== undefined) {
    const value = requirePlainObject(raw.text, "Extension text inference");
    requireExactKeys(value, ["oneshot", "model"], ["oneshot"], "Extension text inference");
    if (value.oneshot !== true || value.model !== undefined && (typeof value.model !== "string" || !value.model.trim() || value.model.length > 128)) throw new Error("Extension text inference declaration is invalid.");
    text = { oneshot: true, ...(typeof value.model === "string" ? { model: value.model } : {}) };
  }
  if (raw.showTaskPreferences !== undefined && typeof raw.showTaskPreferences !== "boolean") throw new Error("showTaskPreferences must be boolean.");
  const mcpApps = raw.mcpApps === undefined ? undefined : parseExtensionApps(raw.mcpApps, tools, network?.hosts ?? []);
  return { html, tools, ...(mcpApps === undefined ? {} : { mcpApps }), ...(card === undefined ? {} : { card }), ...(raw.mail === true ? { mail: true } : {}), ...(mailReader ? { mailReader } : {}), ...(raw.agent === true ? { agent: true } : {}), ...(network ? { network } : {}),
    ...(node === undefined ? {} : { node }), ...(browserExtension ? { browserExtension } : {}), ...(raw.deviceSync === true ? { deviceSync: true } : {}),
    ...(raw.usage === true ? { usage: true } : {}),
    ...(raw.pick === true ? { pick: true } : {}),
    ...(raw.form === true ? { form: true } : {}),
    ...(raw.liveScreens === true ? { liveScreens: true as const } : {}),
    ...(raw.image === undefined ? {} : { image: ["generate"] as const }),
    ...(raw.targets === true ? { targets: true } : {}),
    ...(subscribe === undefined ? {} : { subscribe }),
    ...(tasks ? { tasks } : {}), ...(text ? { text } : {}), ...(typeof raw.showTaskPreferences === "boolean" ? { showTaskPreferences: raw.showTaskPreferences } : {}) };
}

function parseBrowserPageControl(value: unknown): BrowserPageControlDeclaration {
  const raw = requirePlainObject(value, "Browser page control");
  const fields = ["pageControl", "extensionIds", "nativeHost"];
  requireExactKeys(raw, fields, fields, "Browser page control");
  const native = requirePlainObject(raw.nativeHost, "Native messaging host");
  requireExactKeys(native, ["name", "binary"], ["name", "binary"], "Native messaging host");
  const ids = raw.extensionIds;
  if (raw.pageControl !== true || !Array.isArray(ids) || !ids.length || ids.length > 16
    || ids.some(id => typeof id !== "string" || !/^[a-p]{32}$/u.test(id)) || new Set(ids).size !== ids.length
    || typeof native.name !== "string" || native.name.length > 128 || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u.test(native.name)) {
    throw new Error("Invalid browser page control declaration.");
  }
  return { pageControl: true, extensionIds: [...ids], nativeHost: {
    name: native.name, binary: requirePortablePath(native.binary, "Native messaging host directory")
  } };
}

function parseExtensionNode(value: unknown): ExtensionNodeDescriptor {
  const raw = requirePlainObject(value, "Extension Node worker");
  requireExactKeys(raw, ["entry", "methods"], ["entry", "methods"], "Extension Node worker");
  const entry = requirePortablePath(raw.entry, "Extension Node entry");
  if (![".js", ".mjs", ".cjs"].includes(extname(entry)) || !Array.isArray(raw.methods) || raw.methods.length === 0
    || raw.methods.length > 32 || raw.methods.some(method => typeof method !== "string" || !/^[a-zA-Z][a-zA-Z0-9_./:-]{0,127}$/u.test(method))
    || new Set(raw.methods).size !== raw.methods.length) throw new Error("Extension Node entry or methods are invalid.");
  return { entry, methods: [...raw.methods] as string[] };
}

function parseMessageSubscription(value: unknown): ExtensionMessageSubscription {
  const raw = requirePlainObject(value, "Extension message subscription");
  requireExactKeys(raw, ["topics", "hooks"], [], "Extension message subscription");
  const topics = subscriptionNames(raw.topics, MESSAGE_SUBSCRIPTION_TOPICS);
  const hooks = subscriptionNames(raw.hooks, MESSAGE_SUBSCRIPTION_HOOKS);
  if (topics.length === 0 && hooks.length === 0) throw new Error("Extension subscription must declare a topic or hook.");
  return { topics, hooks };
}

function subscriptionNames<Name extends string>(value: unknown, allowed: readonly Name[]): readonly Name[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > allowed.length) throw new Error("Extension subscription names are invalid.");
  const selected = allowed.filter(name => value.includes(name));
  if (selected.length !== value.length) throw new Error("Extension subscription names must be supported and unique.");
  return selected;
}

/** Flat plugin event declarations. */
export function parseExtensionRoutineEvents(value: unknown): ExtensionRoutineEventsDescriptor {
  const raw = requirePlainObject(value, "Routine events");
  requireExactKeys(raw, ["html", "events"], ["html", "events"], "Routine events");
  const html = requirePortablePath(raw.html, "Routine publisher HTML");
  if (extname(html) !== ".html" || posix.dirname(html) === ".") throw new Error("Routine publisher HTML must be in a self-contained directory.");
  if (!Array.isArray(raw.events) || raw.events.length < 1 || raw.events.length > 32) throw new Error("Routine events must declare 1–32 event types.");
  const token = (candidate: unknown): string => {
    if (typeof candidate !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(candidate)) throw new Error("Routine event identifier is invalid.");
    return candidate;
  };
  const events = raw.events.map(item => {
    const event = requirePlainObject(item, "Routine event declaration");
    requireExactKeys(event, ["type", "name", "fields"], ["type", "name", "fields"], "Routine event declaration");
    if (typeof event.name !== "string" || !event.name.trim() || event.name.length > 200 || FORBIDDEN_TEXT.test(event.name)) throw new Error("Routine event name is invalid.");
    if (!Array.isArray(event.fields) || event.fields.length > 32) throw new Error("Routine event fields are invalid.");
    const fields = event.fields.map(token); if (new Set(fields).size !== fields.length) throw new Error("Routine event fields must be unique.");
    return { type: token(event.type), name: event.name, fields };
  });
  if (new Set(events.map(event => event.type)).size !== events.length) throw new Error("Routine event types must be unique.");
  return { html, events };
}

export function validateExtensionRecommendations(value: unknown):
  | { readonly ok: true; readonly items: readonly ExtensionRecommendationDescriptor[] }
  | { readonly ok: false; readonly items: readonly []; readonly reason: string } {
  const failure = {
    ok: false as const,
    items: [] as const,
    reason: "Extension recommendations must contain at most 24 unique bounded tasks in the current-v1 shape."
  };
  if (!Array.isArray(value) || value.length > MAXIMUM_RECOMMENDATIONS) return failure;
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).length > MAXIMUM_RECOMMENDATIONS_BYTES) return failure;
  } catch {
    return failure;
  }

  const ids = new Set<string>();
  const items: ExtensionRecommendationDescriptor[] = [];
  try {
    for (const raw of value) {
      if (!isPlainObject(raw)) return failure;
      requireExactKeys(raw, ["id", "label", "prompt", "command", "locales"], ["id", "label", "prompt"], "Extension recommendation");
      if (typeof raw.id !== "string" || !RECOMMENDATION_ID.test(raw.id) || ids.has(raw.id)
        || !recommendationText(raw.label, MAXIMUM_RECOMMENDATION_LABEL_CHARACTERS, FORBIDDEN_RECOMMENDATION_LABEL)
        || !recommendationText(raw.prompt, MAXIMUM_RECOMMENDATION_PROMPT_CHARACTERS, FORBIDDEN_RECOMMENDATION_PROMPT)
        || raw.command !== undefined && (typeof raw.command !== "string" || !COMMAND_SLUG.test(raw.command))) return failure;
      ids.add(raw.id);

      let locales: Partial<Record<ExtensionRecommendationLocale, ExtensionRecommendationTranslation>> | undefined;
      if (raw.locales !== undefined) {
        if (!isPlainObject(raw.locales)) return failure;
        locales = {};
        for (const [locale, rawTranslation] of Object.entries(raw.locales)) {
          if (!RECOMMENDATION_LOCALES.has(locale as ExtensionRecommendationLocale) || !isPlainObject(rawTranslation)) return failure;
          requireExactKeys(rawTranslation, ["label", "prompt"], ["label", "prompt"], "Extension recommendation translation");
          if (!recommendationText(rawTranslation.label, MAXIMUM_RECOMMENDATION_LABEL_CHARACTERS, FORBIDDEN_RECOMMENDATION_LABEL)
            || !recommendationText(rawTranslation.prompt, MAXIMUM_RECOMMENDATION_PROMPT_CHARACTERS, FORBIDDEN_RECOMMENDATION_PROMPT)) return failure;
          locales[locale as ExtensionRecommendationLocale] = {
            label: rawTranslation.label,
            prompt: rawTranslation.prompt
          };
        }
      }
      items.push({
        id: raw.id,
        label: raw.label,
        prompt: raw.prompt,
        ...(raw.command === undefined ? {} : { command: raw.command }),
        ...(locales === undefined ? {} : { locales })
      });
    }
  } catch {
    return failure;
  }
  return { ok: true, items };
}

export function isExtensionMainViewDescriptor(value: unknown): value is ExtensionMainViewDescriptor {
  if (!isPlainObject(value)) return false;
  try {
    requireExactKeys(value, ["html", "assetRoot", "title", "icon", "open", "side", "multiple"], ["html"], "Extension main view");
    parseMainViewPlacement(value);
    const html = requirePortablePath(value.html, "Extension main-view HTML");
    if (extname(html) !== ".html" || posix.dirname(html) === ".") return false;
    parseOptionalAssetRoot(value.assetRoot, [html], "Extension main-view");
    if (value.title !== undefined) requireTitle(value.title);
    if (value.icon !== undefined) requireIcon(value.icon);
    return true;
  } catch {
    return false;
  }
}

export function parseExtensionTaskView(value: unknown): ExtensionTaskViewDescriptor {
  const raw = requirePlainObject(value, "Extension task view");
  requireExactKeys(raw, ["html", "assetRoot", "title"], ["html"], "Extension task view");
  const html = requirePortablePath(raw.html, "Extension task-view HTML");
  if (extname(html) !== ".html" || posix.dirname(html) === ".") throw new Error("Extension task-view HTML must be in a self-contained directory.");
  const assetRoot = parseOptionalAssetRoot(raw.assetRoot, [html], "Extension task-view");
  const title = raw.title === undefined ? undefined : requireTitle(raw.title);
  if (title !== undefined && title.length > 64) throw new Error("Extension task-view title must not exceed 64 characters.");
  return { html, ...(assetRoot === undefined ? {} : { assetRoot }), ...(title === undefined ? {} : { title }) };
}

export function isExtensionTaskViewDescriptor(value: unknown): value is ExtensionTaskViewDescriptor {
  try { parseExtensionTaskView(value); return true; } catch { return false; }
}

export function hostActionVisible(runtime: ExtensionRuntimeDescriptor, toolName: string) {
  // A host-only package grants use through its declared action. An explicit
  // MCP App visibility list remains authoritative when there is one.
  const ui = runtime.mcpApps?.ui;
  if (!ui) return true;
  const link = Object.hasOwn(ui.tools, toolName) ? ui.tools[toolName] : undefined;
  return !!link && (link.visibility === undefined || link.visibility.includes("app"));
}

function hostArguments(item: Record<string, unknown>) {
  if (item.arguments === undefined) return {};
  const args = requirePlainObject(item.arguments, "Extension host action arguments");
  if (item.position === "message.selection" && Object.hasOwn(args, "selection"))
    throw new Error("Message selections are supplied by the host.");
  if (["dir", "save_dir", "dir_deposit", "save_deposit", "callId", "sessionId"].some(key => Object.hasOwn(args, key)))
    throw new Error("Extension host actions cannot create task or file capabilities.");
  const serialized = JSON.stringify(args, (key, value: unknown) => {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Invalid extension host argument key.");
    return value;
  });
  if (Buffer.byteLength(serialized) > 16 * 1024) throw new Error("Extension host action arguments are too large.");
  return { arguments: structuredClone(args) };
}

function hostTool(item: Record<string, unknown>) {
  if (typeof item.tool !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/u.test(item.tool) || item.view !== undefined)
    throw new Error("Extension host actions require exactly one view or tool.");
  return { tool: item.tool, ...hostArguments(item) };
}

export function acceptsAssistantSelection(item: ExtensionHostUiContribution) {
  return item.position === "message.selection" && item.visible !== false && !item.dynamicItems && !item.options && !item.kind
    && (!item.match?.roles || item.match.roles.includes("assistant")) && !item.match?.plugins && !item.match?.tools;
}

export function parseExtensionHostUi(value: unknown): ExtensionHostUiDescriptor {
  const raw = requirePlainObject(value, "Extension host UI");
  requireExactKeys(raw, ["views", "contributions", "commands", "composerPet", "capabilities", "settings", "appearance"], [], "Extension host UI");
  const settings = raw.settings === undefined ? [] : parsePluginSettingFields(raw.settings);
  if (raw.capabilities !== undefined && (!Array.isArray(raw.capabilities) || !raw.capabilities.length
    || new Set(raw.capabilities).size !== raw.capabilities.length || raw.capabilities.some(item => item !== "context" && item !== "draft" && item !== "visibility" && item !== "appearance" && item !== "history")))
    throw new Error("Invalid extension host capabilities.");
  let appearance: ExtensionHostUiDescriptor["appearance"];
  if (raw.appearance !== undefined) {
    const declaration = requirePlainObject(raw.appearance, "Extension appearance");
    requireExactKeys(declaration, ["fields", "resources"], ["fields"], "Extension appearance");
    const fields = declaration.fields;
    if (!Array.isArray(fields) || !fields.length || fields.length > EXTENSION_APPEARANCE_FIELDS.length
      || new Set(fields).size !== fields.length || !fields.every(item => EXTENSION_APPEARANCE_FIELDS.includes(item)))
      throw new Error("Invalid extension appearance fields.");
    const ids = new Set<string>();
    const resources = readHostUiList(declaration.resources, 64, "Appearance resources").map((item): ExtensionAppearanceAsset => {
      requireExactKeys(item, ["id", "kind", "path"], ["id", "kind", "path"], "Appearance resource");
      const { id, kind } = item;
      if (!isExtensionAppearanceAssetId(id) || ids.has(id) || kind !== "font" && kind !== "image" && kind !== "video") {
        throw new Error("Invalid extension appearance resource.");
      }
      ids.add(id);
      return { id, kind, path: requirePortablePath(item.path, "Appearance resource") };
    });
    appearance = { fields, ...(resources.length && { resources }) };
  } else if (raw.capabilities?.includes("appearance")) {
    appearance = { fields: [...EXTENSION_APPEARANCE_FIELDS] };
  }
  const views = readHostUiList(raw.views, 24, "Host views").map(item => {
    requireExactKeys(item, ["id", "title", "html", "assetRoot", "scope"], ["id", "title", "html"], "Host view");
    if (!isExtensionHostUiId(item.id) || item.scope !== undefined && item.scope !== "global" && item.scope !== "task") {
      throw new Error("Extension host view identity or scope is invalid.");
    }
    const { html, assetRoot } = parseExtensionTaskView({ html: item.html, ...(item.assetRoot === undefined ? {} : { assetRoot: item.assetRoot }) });
    const scope = item.scope === "task" ? "task" as const : "global" as const;
    return { id: item.id, title: requireTitle(item.title), html, ...(assetRoot === undefined ? {} : { assetRoot }), scope };
  });
  if (new Set(views.map(view => view.id)).size !== views.length) throw new Error("Extension host view IDs must be unique.");
  const contributions = readHostUiList(raw.contributions, 32, "Host contributions").map(item => {
    requireExactKeys(item, ["id", "title", "position", "kind", "view", "inline", "tool", "arguments", "visible", "dynamicItems", "options", "match", "trigger", "accept", "messageAccess", "icon", "iconOnly", "remoteSessions", "presentation", "liveStatus"], ["id", "title", "position"], "Host contribution");
    if (!isExtensionHostUiId(item.id) || !isExtensionHostUiPosition(item.position)) {
      throw new Error("Extension host contribution identity or position is invalid.");
    }
    const body = item.position === "message.body" || item.position === "tool.body";
    const remote = item.remoteSessions === true;
    if (item.liveStatus !== undefined && (typeof item.liveStatus !== "boolean" || item.liveStatus && (
      item.position !== "statusbar" && item.position !== "statusbar.trailing" || item.visible === false
      || item.kind !== "button" && item.kind !== "status" || item.dynamicItems || item.options !== undefined || item.inline !== undefined)))
      throw new Error("Live controls must be declared status bar items or buttons.");
    if (item.remoteSessions !== undefined && typeof item.remoteSessions !== "boolean"
      || item.presentation !== undefined && (!remote || item.presentation !== "popover" || item.view === undefined)
      || remote && (!Array.isArray(raw.capabilities) || !raw.capabilities.includes("history")
        || item.position !== "statusbar" && item.position !== "statusbar.trailing"
        || item.kind !== "status" && (item.kind !== "button" || !(item.tool !== undefined && item.view === undefined
          || item.view !== undefined && item.tool === undefined && item.presentation === "popover"))
        || item.dynamicItems || item.options !== undefined || item.inline !== undefined))
      throw new Error("Remote task controls require explicit history access and a status, tool button or popover on the status bar.");
    const menu = ["message.menu", "message.selection", "workdir.menu", "window.titlebar", "session.menu", "sidebar.navigation"].includes(item.position);
    if (menu && item.kind !== undefined && item.kind !== "button" || body && item.tool !== undefined)
      throw new Error("Invalid menu or message display.");
    const match: { roles?: string[]; tools?: string[]; plugins?: string[] } = {};
    if (item.match !== undefined) {
      if (!body && !["message.menu", "message.actions", "message.selection", "turn.footer"].includes(item.position))
        throw new Error("Message matching requires a message control.");
      const filters = requirePlainObject(item.match, "Message filters");
      requireExactKeys(filters, ["roles", "tools", "plugins"], [], "Message filters");
      for (const key of ["roles", "tools", "plugins"] as const) {
        const values = filters[key]; if (values === undefined) continue;
        if (!Array.isArray(values) || !values.length || values.length > 64 || new Set(values).size !== values.length
          || values.some(value => typeof value !== "string" || !value || value.length > 256 || FORBIDDEN_TEXT.test(value)
            || key === "roles" && value !== "user" && value !== "assistant")) throw new Error("Invalid extension message filter.");
        match[key] = [...values];
      }
    }
    const completion = item.position === "composer.completion", attachment = item.position === "composer.attachment";
    if (completion !== (item.trigger !== undefined) || attachment !== (item.accept !== undefined)
      || completion && item.trigger !== "/" && item.trigger !== "@"
      || (completion || attachment) && (item.tool === undefined || item.kind !== undefined && item.kind !== "button"))
      throw new Error("Invalid extension composer provider.");
    let accept: ExtensionComposerAccept | undefined;
    if (attachment) {
      const types = requirePlainObject(item.accept, "Attachment types");
      requireExactKeys(types, ["extensions", "mimeTypes"], [], "Attachment types");
      if (!isExtensionComposerAccept(types)) throw new Error("Invalid attachment types.");
      accept = structuredClone(types);
    }
    const { messageAccess, icon, iconOnly } = item;
    if (messageAccess !== undefined && (messageAccess !== "read" && messageAccess !== "append" && messageAccess !== "transform"
      || item.position !== "message.actions" || item.tool === undefined || item.kind !== undefined && item.kind !== "button"
      || match.roles?.some(role => role !== "assistant"))) throw new Error("Message access requires a local assistant action.");
    if (iconOnly !== undefined && (typeof iconOnly !== "boolean" || !icon)
      || icon !== undefined && (item.position !== "message.actions" || item.kind !== undefined && item.kind !== "button"
        || typeof icon !== "string" || icon.length > 64 || !icon.trim() || FORBIDDEN_TEXT.test(icon)))
      throw new Error("Invalid message action icon.");
    const selection = { ...(item.match === undefined ? {} : { match }), ...(icon === undefined ? {} : { icon }),
      ...(item.liveStatus === true && { liveStatus: true as const, ...(item.kind === "button" && { kind: "button" as const }) }),
      ...(remote && { remoteSessions: true as const, ...(item.kind === "button" && { kind: "button" as const }),
        ...(item.presentation === "popover" && { presentation: "popover" as const }) }),
      ...(iconOnly === true && { iconOnly: true as const }) };
    if (item.tool !== undefined) {
      const tool = hostTool(item);
      if (messageAccess && tool.arguments && Object.hasOwn(tool.arguments, "message"))
        throw new Error("Message input is supplied by the host.");
      if ((completion || attachment) && tool.arguments && ["attachment", "trigger", "query"].some(key => Object.hasOwn(tool.arguments!, key)))
        throw new Error("Composer input is supplied by the host.");
      if (item.inline !== undefined || item.position === "settings.section" || item.position === "sidebar.section"
        || item.kind !== undefined && item.kind !== "button" && item.kind !== "select"
        || item.dynamicItems !== undefined && typeof item.dynamicItems !== "boolean"
        || item.visible !== undefined && typeof item.visible !== "boolean"
        || item.dynamicItems && (item.position !== "composer.header" && item.position !== "composer.toolbar" || item.kind === "select")
        || item.kind === "select" && (item.position === "session.menu" || item.position === "sidebar.navigation")
        || item.kind !== "select" && item.options !== undefined) throw new Error("Invalid extension tool placement.");
      const options = readHostUiList(item.options, 64, "Extension host choices").map(option => {
        requireExactKeys(option, ["label", "value"], ["label", "value"], "Extension host choice");
        return { label: requireTitle(option.label), value: requireTitle(option.value) };
      });
      if (item.kind === "select" && !options.length || new Set(options.map(option => option.value)).size !== options.length
        || (item.dynamicItems || options.length) && tool.arguments && Object.hasOwn(tool.arguments, "value"))
        throw new Error("Extension host choices require distinct, host-selected values.");
      return { id: item.id, title: requireTitle(item.title), position: item.position, ...selection, ...tool,
        ...(messageAccess === undefined ? {} : { messageAccess: messageAccess as import("@joko/contracts").ExtensionMessagePermission }),
        ...(completion ? { trigger: item.trigger as "/" | "@" } : {}), ...(accept ? { accept } : {}),
        ...(item.dynamicItems === true && { dynamicItems: true as const }), ...(options.length && { kind: "select" as const, options }),
        ...(typeof item.visible === "boolean" && { visible: item.visible }) };
    }
    if (item.arguments !== undefined && item.position !== "message.selection" || item.visible !== undefined || item.dynamicItems !== undefined || item.options !== undefined)
      throw new Error("This host control requires a declared tool.");
    const view = views.find(candidate => candidate.id === item.view);
    if (item.kind === "status") {
      if (item.view !== undefined || item.inline !== undefined || item.position !== "statusbar" && item.position !== "statusbar.trailing") {
        throw new Error("Extension status contributions require a status bar position.");
      }
    } else if (item.kind !== undefined && item.kind !== "button" || !view
      || item.inline !== undefined && (item.inline !== true || view.scope !== "task"
        || item.position !== "composer.header" && item.position !== "composer.toolbar")
      || item.position === "settings.section" && view.scope !== "global") {
      throw new Error("Extension contribution must open a declared view. Inline views require a task composer.");
    }
    return { id: item.id, title: requireTitle(item.title), position: item.position, ...selection, ...(view === undefined ? { kind: "status" as const } : { view: view.id }),
      ...hostArguments(item),
      ...(item.inline === true ? { inline: true as const } : {}) };
  });
  if (new Set(contributions.map(item => item.id)).size !== contributions.length) throw new Error("Extension host contribution IDs must be unique.");
  const commands = readHostUiList(raw.commands, 24, "Host commands").map(item => {
    requireExactKeys(item, ["id", "title", "view", "tool", "arguments", "shortcut"], ["id", "title"], "Host command");
    const view = views.find(candidate => candidate.id === item.view);
    if (!isExtensionHostUiId(item.id) || item.tool === undefined && (!view || item.arguments !== undefined)
      || item.shortcut !== undefined && !parseExtensionHostUiShortcut(item.shortcut)) {
      throw new Error("Extension host command requires a declared action with an optional valid shortcut.");
    }
    return { id: item.id, title: requireTitle(item.title), ...(item.tool === undefined ? { view: view!.id } : hostTool(item)),
      ...(typeof item.shortcut === "string" ? { shortcut: item.shortcut.trim() } : {}) };
  });
  if (new Set(commands.map(item => item.id)).size !== commands.length) throw new Error("Extension host command IDs must be unique.");
  const composerPet = raw.composerPet === undefined ? undefined : parseExtensionComposerPet(raw.composerPet, views);
  if (contributions.length === 0 && commands.length === 0 && !settings.length && !composerPet && !views.some(view => view.scope === "task")) {
    throw new Error("Extension host UI must declare a contribution, command, settings, task page or composer pet.");
  }
  return { views, contributions, ...(settings.length ? { settings } : {}), ...(commands.length ? { commands } : {}), ...(composerPet === undefined ? {} : { composerPet }),
    ...(appearance && { appearance }),
    ...(raw.capabilities === undefined ? {} : { capabilities: raw.capabilities }) };
}

function readHostUiList(value: unknown, limit: number, label: string): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${label} exceeds the package declaration limit.`);
  return value.map(item => requirePlainObject(item, label));
}

function parseExtensionComposerPet(value: unknown, views: readonly ExtensionHostUiView[]): ExtensionComposerPet {
  const raw = requirePlainObject(value, "Extension composer pet");
  requireExactKeys(raw, ["view", "width", "height", "overhang", "hitArea", "menu"], ["view", "width", "height"], "Extension composer pet");
  const view = views.find(item => item.id === raw.view && item.scope === "global");
  const { width, height, overhang = 0 } = raw;
  if (!view || !boundedInteger(width, 24, 96) || !boundedInteger(height, 24, 96) || !boundedInteger(overhang, 0, Math.min(24, height / 2))) {
    throw new Error("Extension composer pet requires a global view and bounded dimensions.");
  }
  const hitArea = raw.hitArea === undefined ? undefined : readHostUiList(raw.hitArea, 24, "Composer pet hit area").map(point => {
    requireExactKeys(point, ["x", "y"], ["x", "y"], "Composer pet point");
    if (!boundedInteger(point.x, 0, width) || !boundedInteger(point.y, 0, height - overhang)) {
      throw new Error("Extension composer pet point falls outside its hit area.");
    }
    return { x: point.x, y: point.y };
  });
  if (hitArea && hitArea.length < 3) throw new Error("Extension composer pet hit area needs at least three points.");
  const menu = raw.menu === undefined ? undefined : readHostUiList(raw.menu, 8, "Composer pet menu").map(item => {
    requireExactKeys(item, ["id", "title"], ["id", "title"], "Composer pet menu item");
    if (!isExtensionHostUiId(item.id) || typeof item.title !== "string" || item.title.length > 48) {
      throw new Error("Extension composer pet menu item is invalid.");
    }
    return { id: item.id, title: requireTitle(item.title) };
  });
  if (menu && (!menu.length || new Set(menu.map(item => item.id)).size !== menu.length)) {
    throw new Error("Extension composer pet menu item IDs must be unique.");
  }
  return { view: view.id, width, height, overhang, ...(hitArea ? { hitArea } : {}), ...(menu ? { menu } : {}) };
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseExtensionSettings(value: unknown): ExtensionSettingsDescriptor {
  const raw = requirePlainObject(value, "Extension settings");
  requireExactKeys(raw, ["html", "mobileHtml", "assetRoot", "title", "height"], ["html"], "Extension settings");
  const html = requirePortablePath(raw.html, "Extension settings HTML");
  const mobileHtml = raw.mobileHtml === undefined ? undefined : requirePortablePath(raw.mobileHtml, "Mobile settings HTML");
  const htmlPaths = [html, ...(mobileHtml === undefined ? [] : [mobileHtml])];
  if (htmlPaths.some(path => extname(path) !== ".html" || posix.dirname(path) === ".")) {
    throw new Error("Extension settings HTML must be a lowercase .html file in a self-contained directory.");
  }
  const assetRoot = parseOptionalAssetRoot(raw.assetRoot, htmlPaths, "Extension settings");
  if (raw.height !== undefined && (typeof raw.height !== "number" || !Number.isInteger(raw.height) || raw.height < 160 || raw.height > 800)) {
    throw new Error("Extension settings height must be between 160 and 800.");
  }
  return { html, ...(mobileHtml === undefined ? {} : { mobileHtml }),
    ...(assetRoot === undefined ? {} : { assetRoot }),
    ...(raw.title === undefined ? {} : { title: requireTitle(raw.title) }),
    ...(typeof raw.height === "number" ? { height: raw.height } : {}) };
}

export function isExtensionSettingsDescriptor(value: unknown): value is ExtensionSettingsDescriptor {
  try { parseExtensionSettings(value); return true; } catch { return false; }
}

function parseOptionalAssetRoot(
  value: unknown,
  htmlPaths: readonly string[],
  label: string
): string | undefined {
  if (value === undefined) return undefined;
  const assetRoot = requirePortablePath(value, `${label} assetRoot`);
  for (const html of htmlPaths) {
    const rel = posix.relative(assetRoot, html);
    if (rel === "" || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) {
      throw new Error(`${label} HTML must stay inside its declared assetRoot.`);
    }
  }
  return assetRoot;
}

function parseMainViewPlacement(value: Record<string, unknown>): Pick<ExtensionMainViewDescriptor, "open" | "side" | "multiple"> {
  if (value.open !== undefined && !["page", "sidebar", "window"].includes(value.open as string)) throw new Error("Extension main-view open must be page, sidebar or window.");
  if (value.side !== undefined && (value.open !== "sidebar" || !["left", "right", "top", "bottom"].includes(value.side as string))) throw new Error("Extension main-view side requires sidebar mode and a supported edge.");
  if (value.multiple !== undefined && value.multiple !== true) throw new Error("Extension main-view multiple must be true when declared.");
  return { ...(value.open === undefined ? {} : { open: value.open as NonNullable<ExtensionMainViewDescriptor["open"]> }),
    ...(value.side === undefined ? {} : { side: value.side as NonNullable<ExtensionMainViewDescriptor["side"]> }),
    ...(value.multiple === true ? { multiple: true } : {}) };
}

export function isExtensionLibraryDescriptor(value: unknown): value is ExtensionLibraryDescriptor {
  if (!isPlainObject(value)) return false;
  try {
    requireExactKeys(value, ["schemaVersion"], ["schemaVersion"], "Extension Library declaration");
    return value.schemaVersion === 1;
  } catch {
    return false;
  }
}

function requirePortablePath(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "" || value.length > MAXIMUM_PATH_CHARACTERS || value !== value.trim()
    || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/u.test(value) || FORBIDDEN_TEXT.test(value)) {
    throw new Error(`${label} is not a portable package-relative path.`);
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || !PORTABLE_COMPONENT.test(part)
      || part.endsWith(".") || part.endsWith(" "))) {
    throw new Error(`${label} is not a portable package-relative path.`);
  }
  return value;
}

function normalizeKnownPath(value: string, label: string): string {
  return requirePortablePath(value.replaceAll("\\", "/"), label);
}

function requireTitle(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAXIMUM_TITLE_CHARACTERS
    || value !== value.trim() || FORBIDDEN_TEXT.test(value)) throw new Error("Extension main-view title is invalid.");
  return value;
}

function requireIcon(value: unknown): ExtensionMainViewIcon {
  if (typeof value !== "string" || !ICONS.has(value)) throw new Error("Extension main-view icon is invalid.");
  return value as ExtensionMainViewIcon;
}

function recommendationText(value: unknown, maximum: number, forbidden: RegExp): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum && !forbidden.test(value);
}

function requirePlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${label} must be an object.`);
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function requireExactKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  required: readonly string[],
  label: string
): void {
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${label} has an invalid shape.`);
  }
}
/** Resident logic runs in a separate browser sandbox, without Node or UI authority. */
const APP_CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const;
export interface ExtensionAppPage {
  readonly uri: string;
  readonly file: string;
  readonly assetRoot?: string;
  readonly prefersBorder?: boolean;
  readonly initialHeight?: number;
  readonly hostFullscreenButton?: boolean;
  readonly localOnly?: boolean;
  readonly browserFeatures?: readonly ("worker" | "wasm")[];
  readonly csp?: Partial<Record<typeof APP_CSP_KEYS[number], string[]>>;
}
interface ExtensionAppTool {
  readonly resourceUri?: string;
  readonly visibility?: ("model" | "app")[];
}
interface ExtensionApps {
  readonly ui: { readonly resources: ExtensionAppPage[]; readonly tools: Record<string, ExtensionAppTool> };
}

function parseExtensionApps(value: unknown, tools: readonly { name: string }[], hosts: readonly string[]): ExtensionApps {
  const root = requirePlainObject(value, "Extension MCP Apps");
  requireExactKeys(root, ["ui"], ["ui"], "Extension MCP Apps");
  const ui = requirePlainObject(root.ui, "Extension MCP Apps UI");
  requireExactKeys(ui, ["resources", "tools"], ["resources", "tools"], "Extension MCP Apps UI");
  if (!Array.isArray(ui.resources) || !ui.resources.length || ui.resources.length > 16) throw new Error("Invalid Extension App resource count.");
  const uris = new Set<string>();
  const resources = ui.resources.map(item => {
    const raw = requirePlainObject(item, "Extension App resource");
    requireExactKeys(raw, ["uri", "file", "assetRoot", "prefersBorder", "initialHeight", "hostFullscreenButton", "localOnly", "browserFeatures", "csp"], ["uri", "file"], "Extension App resource");
    const uri = uiToolUri({ _meta: { ui: { resourceUri: raw.uri } } });
    const file = requirePortablePath(raw.file, "Extension App HTML");
    const assetRoot = parseOptionalAssetRoot(raw.assetRoot, [file], "Extension App");
    if (!uri || uri.length <= 5 || uris.has(uri) || !/\.html?$/iu.test(file)
      || raw.initialHeight !== undefined && (typeof raw.initialHeight !== "number" || !Number.isFinite(raw.initialHeight))
      || raw.hostFullscreenButton !== undefined && typeof raw.hostFullscreenButton !== "boolean"
      || raw.prefersBorder !== undefined && typeof raw.prefersBorder !== "boolean") throw new Error("Invalid Extension App resource.");
    uris.add(uri);
    const features = raw.browserFeatures;
    if (raw.localOnly !== undefined && typeof raw.localOnly !== "boolean") throw new Error("Invalid Extension App localOnly.");
    if (features !== undefined && (!Array.isArray(features) || features.length > 2
      || features.some(value => value !== "worker" && value !== "wasm") || features.length !== new Set(features).size)) {
      throw new Error("Extension App browserFeatures must contain distinct worker or wasm entries.");
    }
    const csp: ExtensionAppPage["csp"] = {};
    if (raw.csp !== undefined) {
      const domains = requirePlainObject(raw.csp, "Extension App CSP");
      requireExactKeys(domains, APP_CSP_KEYS, [], "Extension App CSP");
      for (const key of APP_CSP_KEYS) {
        const values = domains[key];
        if (values === undefined) continue;
        if (!Array.isArray(values) || !values.every(item => typeof item === "string")) throw new Error("Invalid Extension App CSP.");
        csp[key] = validateCspDomains(values);
        for (const domain of csp[key]) {
          const url = new URL(domain);
          if (url.protocol !== "https:" && !(key === "connectDomains" && url.protocol === "wss:")
            || !hosts.some(host => extensionNetworkHostMatches(host, url.hostname))) throw new Error("Extension App CSP must stay within declared network hosts.");
        }
      }
    }
    return { uri, file, ...(assetRoot === undefined ? {} : { assetRoot }),
      ...(raw.initialHeight === undefined ? {} : { initialHeight: raw.initialHeight }),
      ...(raw.hostFullscreenButton === undefined ? {} : { hostFullscreenButton: raw.hostFullscreenButton }),
      ...(raw.localOnly === undefined ? {} : { localOnly: raw.localOnly }),
      ...(features === undefined ? {} : { browserFeatures: [...features] }),
      ...(raw.prefersBorder === undefined ? {} : { prefersBorder: raw.prefersBorder }), ...(raw.csp === undefined ? {} : { csp }) };
  });
  const links: Record<string, ExtensionAppTool> = {};
  for (const [name, raw] of Object.entries(requirePlainObject(ui.tools, "Extension App tools"))) {
    const link = requirePlainObject(raw, "Extension App tool");
    requireExactKeys(link, ["resourceUri", "visibility"], [], "Extension App tool");
    const { resourceUri, visibility } = link;
    if (Object.hasOwn(Object.prototype, name) || !tools.some(tool => tool.name === name)
      || resourceUri !== undefined && (typeof resourceUri !== "string" || !uris.has(resourceUri))
      || visibility !== undefined && (!Array.isArray(visibility) || !visibility.length || new Set(visibility).size !== visibility.length
        || !visibility.every(item => item === "app" || item === "model"))) throw new Error("Invalid Extension App tool binding.");
    links[name] = { ...(resourceUri === undefined ? {} : { resourceUri }), ...(visibility === undefined ? {} : { visibility: [...visibility] }) };
  }
  if (!Object.values(links).some(link => link.resourceUri && (!link.visibility || link.visibility.includes("model")))) {
    throw new Error("Extension Apps require a model-visible tool with an original resource.");
  }
  return { ui: { resources, tools: links } };
}

export interface ExtensionRuntimeDescriptor {
  readonly mcpApps?: ExtensionApps;
  readonly html: string;
  readonly form?: true;
  readonly liveScreens?: true;
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>>; readonly readOnly: boolean }[];
  readonly card?: { readonly externalLinks?: true; readonly mobilePreview?: true };
  readonly mail?: true;
  readonly mailReader?: MailReaderDeclaration;
  readonly agent?: true;
  readonly deviceSync?: true;
  readonly usage?: true;
  readonly subscribe?: ExtensionMessageSubscription;
  readonly pick?: true;
  readonly image?: readonly ["generate"];
  readonly targets?: true;
  readonly network?: ExtensionNetworkDeclaration;
  readonly node?: ExtensionNodeDescriptor;
  readonly browserExtension?: BrowserPageControlDeclaration;
  readonly tasks?: { readonly hidden?: true };
  readonly text?: { readonly oneshot: true; readonly model?: string };
  readonly showTaskPreferences?: boolean;
}
