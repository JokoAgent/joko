import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import {
  ExtensionPackageAction,
  OperationMutationSchema,
  OperationState,
  type ExtensionCatalogEntry
} from "@joko/contracts";
import {
  createOrchestratorApplication,
  createPublicServer,
  type OrchestratorApplication,
  type OrchestratorConfig
} from "@joko/orchestrator";

import {
  createE2eClients,
  type E2eClients,
  type PairedClient
} from "./connect-clients.js";
import { submit } from "./operations.js";

export const LIBRARY_PACKAGE_NAME = "@joko-e2e/library-surface";
export const LIBRARY_EXTENSION_LABEL = "Library Surface";

export interface ExtensionLibrarySystemFixtureOptions {
  readonly desktopForms?: boolean;
  readonly hostUi?: boolean;
  readonly hostAppearance?: "fonts" | "wallpaper";
  readonly liveScreens?: boolean;
  readonly rootDirectory?: string;
  readonly webDirectory?: string;
  readonly externalBrowserExecutable?: string;
  readonly keepRoot?: boolean;
  readonly beforePreviewImage?: (method: string) => Promise<void>;
}

/**
 * Production Store/Host/Connect composition for Extension Library product-chain
 * evidence. No fake manager or direct service handler participates in this fixture.
 */
export class ExtensionLibrarySystemFixture {
  readonly rootDirectory: string;
  readonly workspaceDirectory: string;
  readonly catalogDirectory: string;
  readonly baseUrl: string;
  readonly application: OrchestratorApplication;
  readonly anonymous: E2eClients;
  readonly #publicServer: Awaited<ReturnType<typeof createPublicServer>>;
  readonly #pairingCodes: ReadonlyMap<string, string>;
  readonly #removePairingListener: () => void;
  readonly #removeRootOnClose: boolean;
  #closed = false;

  private constructor(input: {
    readonly rootDirectory: string;
    readonly workspaceDirectory: string;
    readonly catalogDirectory: string;
    readonly baseUrl: string;
    readonly application: OrchestratorApplication;
    readonly publicServer: Awaited<ReturnType<typeof createPublicServer>>;
    readonly pairingCodes: ReadonlyMap<string, string>;
    readonly removePairingListener: () => void;
    readonly removeRootOnClose: boolean;
  }) {
    this.rootDirectory = input.rootDirectory;
    this.workspaceDirectory = input.workspaceDirectory;
    this.catalogDirectory = input.catalogDirectory;
    this.baseUrl = input.baseUrl;
    this.application = input.application;
    this.#publicServer = input.publicServer;
    this.#pairingCodes = input.pairingCodes;
    this.#removePairingListener = input.removePairingListener;
    this.#removeRootOnClose = input.removeRootOnClose;
    this.anonymous = createE2eClients(input.baseUrl, undefined, 60_000);
  }

  static async start(options: ExtensionLibrarySystemFixtureOptions = {}): Promise<ExtensionLibrarySystemFixture> {
    const ownsRoot = options.rootDirectory === undefined;
    const requestedRoot = options.rootDirectory ?? await mkdtemp(join(tmpdir(), "joko-extension-library-system-e2e-"));
    const rootDirectory = process.env.GITHUB_ACTIONS === "true" ? await realpath(requestedRoot) : requestedRoot;
    const workspaceDirectory = join(rootDirectory, "workspace");
    const dataDirectory = join(rootDirectory, "data");
    const catalogDirectory = join(rootDirectory, "catalog");
    let application: OrchestratorApplication | undefined;
    let publicServer: Awaited<ReturnType<typeof createPublicServer>> | undefined;
    let removePairingListener: (() => void) | undefined;
    try {
      await Promise.all([
        mkdir(workspaceDirectory, { recursive: true }),
        mkdir(dataDirectory, { recursive: true })
      ]);
      await writeFile(join(workspaceDirectory, "README.md"), "# Extension Library system E2E\n", { flag: "a" });
      await writeLibraryPackageCatalog(catalogDirectory, options);
      const config: OrchestratorConfig = {
        host: "127.0.0.1",
        port: 0,
        internalPort: 4317,
        publicOrigin: "http://127.0.0.1",
        internalOrigin: "http://127.0.0.1:4317",
        dataDirectory,
        databasePath: join(dataDirectory, "orchestrator.db"),
        allowInsecureLoopback: true,
        allowInsecureLan: false,
        lanDiscoveryEnabled: false,
        piAgentHome: join(dataDirectory, "pi-agent-home"),
        workspace: {
          id: "workspace-extension-library-e2e",
          root: workspaceDirectory,
          displayName: "Extension Library system E2E",
          trusted: true
        },
        artifactDirectory: join(dataDirectory, "artifacts"),
        webDirectory: options.webDirectory ?? join(rootDirectory, "web-not-used-by-connect-e2e"),
        ...(options.externalBrowserExecutable === undefined ? {} : { browser: { executablePath: options.externalBrowserExecutable, headless: true } }),
        corsOrigins: []
      };
      application = await createOrchestratorApplication(config, { desktopExtensionForms: options.desktopForms });
      const pairingCodes = new Map<string, string>();
      removePairingListener = application.connections.onPairingIssued((challenge) => {
        pairingCodes.set(challenge.id, challenge.code);
      });
      application.connections.openPairingWindow();
      publicServer = await createPublicServer(application);
      publicServer.log.level = "silent";
      const beforePreviewImage = options.beforePreviewImage;
      if (beforePreviewImage !== undefined) publicServer.addHook("preHandler", async request => {
        if (/^\/v1\/extensions\/main-views\/[^/]+\/[^/]+\/preview\.png$/u.test(request.url)) {
          await beforePreviewImage(request.method);
        }
      });
      await publicServer.listen({ host: "127.0.0.1", port: 0 });
      const address = publicServer.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Orchestrator did not expose an ephemeral TCP port.");
      }
      return new ExtensionLibrarySystemFixture({
        rootDirectory,
        workspaceDirectory,
        catalogDirectory,
        baseUrl: `http://127.0.0.1:${address.port}`,
        application,
        publicServer,
        pairingCodes,
        removePairingListener,
        removeRootOnClose: ownsRoot && options.keepRoot !== true
      });
    } catch (error) {
      removePairingListener?.();
      await publicServer?.close().catch(() => undefined);
      await application?.close().catch(() => undefined);
      if (ownsRoot) await rm(rootDirectory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      throw error;
    }
  }

  clients(authKey: string): E2eClients {
    return createE2eClients(this.baseUrl, authKey, 60_000);
  }

  async pair(displayName = "Extension Library system E2E"): Promise<PairedClient> {
    const begun = await this.anonymous.connection.beginPairing({ deviceDisplayName: displayName });
    const challenge = begun.challenge;
    if (challenge === undefined) throw new Error("Orchestrator returned no pairing challenge.");
    const code = this.#pairingCodes.get(challenge.challengeId);
    if (code === undefined) throw new Error("The trusted pairing observer did not receive the out-of-band code.");
    const completed = await this.anonymous.connection.completePairing({
      challengeId: challenge.challengeId,
      humanCode: code,
      deviceDisplayName: displayName
    });
    const authKey = completed.result?.authKey;
    const connectionId = completed.result?.connection?.connectionId;
    const deviceId = completed.result?.device?.deviceId;
    if (!authKey || !connectionId || !deviceId) throw new Error("Orchestrator returned no paired Connection authority.");
    return { authKey, connectionId, deviceId, clients: this.clients(authKey) };
  }

  pairingCode(challengeId: string): string {
    const code = this.#pairingCodes.get(challengeId);
    if (code === undefined) throw new Error(`The fixture did not observe pairing challenge ${challengeId}.`);
    return code;
  }

  async close(options: { readonly removeRoot?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#removePairingListener();
    await this.#publicServer.close();
    await this.application.close();
    if (options.removeRoot ?? this.#removeRootOnClose) {
      await rm(this.rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function installLibraryExtension(
  fixture: Pick<ExtensionLibrarySystemFixture, "catalogDirectory">,
  paired: PairedClient
): Promise<ExtensionCatalogEntry> {
  const sourceCatalog = await paired.clients.extension.listExtensionSources({ page: { pageSize: 100 } });
  const catalogRevision = sourceCatalog.catalogRevision?.value;
  if (catalogRevision === undefined) throw new Error("Extension source catalog returned no revision.");
  const added = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
    payload: {
      case: "addExtensionSource",
      value: {
        source: { kind: { case: "local", value: { path: fixture.catalogDirectory } } },
        expectedCatalogRevision: { value: catalogRevision }
      }
    }
  }), randomUUID());
  requireSucceeded(added.state, "add the local Extension source");

  const availableCatalog = await paired.clients.extension.listExtensions({
    query: LIBRARY_EXTENSION_LABEL,
    page: { pageSize: 100 }
  });
  const available = availableCatalog.extensions.find((entry) =>
    entry.owner?.kind.case === "source" && entry.library !== undefined && entry.mainView !== undefined);
  const availableRevision = available?.revision?.value;
  if (available === undefined || availableRevision === undefined) {
    throw new Error("The local source did not publish the Library Extension.");
  }
  const previewResponse = await paired.clients.extension.getExtensionPackagePreview({
    extensionId: available.extensionId,
    expectedRevision: { value: availableRevision },
    backendId: "pi"
  });
  const preview = previewResponse.preview;
  const previewRevision = preview?.extensionRevision?.value;
  if (preview === undefined || previewRevision === undefined || preview.action !== ExtensionPackageAction.INSTALL) {
    throw new Error("The Library Extension did not produce an install preview.");
  }
  const adopted = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
    payload: {
      case: "adoptExtensionPackage",
      value: {
        extensionId: preview.extensionId,
        expectedRevision: { value: previewRevision },
        backendId: preview.backendId,
        expectedAction: preview.action,
        expectedCurrentResourceId: "",
        allowSourceReplacement: false
      }
    }
  }), randomUUID());
  requireSucceeded(adopted.state, "install the Library Extension package");
  let installed = requireInstalledLibraryExtension(await paired.clients.extension.listExtensions({
    page: { pageSize: 100 }
  }));
  if (!installed.enabled) {
    const installedRevision = installed.revision?.value;
    if (installedRevision === undefined) throw new Error("The installed Library Extension returned no revision.");
    const enabled = await submit(paired.clients.operation, paired.connectionId, create(OperationMutationSchema, {
      payload: {
        case: "setExtensionEnabled",
        value: {
          extensionId: installed.extensionId,
          enabled: true,
          expectedRevision: { value: installedRevision }
        }
      }
    }), randomUUID());
    requireSucceeded(enabled.state, "enable the Library Extension");
    const response = await paired.clients.extension.getExtension({ extensionId: installed.extensionId });
    if (response.extension === undefined) throw new Error("The enabled Library Extension disappeared from the catalog.");
    installed = response.extension;
  }
  if (!installed.enabled) throw new Error("The installed Library Extension did not become enabled.");
  return installed;
}

export function requireInstalledLibraryExtension(catalog: {
  readonly extensions: readonly ExtensionCatalogEntry[];
}): ExtensionCatalogEntry {
  const installed = catalog.extensions.find((entry) => entry.owner?.kind.case === "resource"
    && entry.installed && entry.library !== undefined && entry.mainView !== undefined);
  if (installed === undefined || installed.revision === undefined) {
    const summary = catalog.extensions.map((entry) => ({
      id: entry.extensionId,
      name: entry.name,
      owner: entry.owner?.kind.case,
      installed: entry.installed,
      enabled: entry.enabled,
      library: entry.library !== undefined,
      mainView: entry.mainView !== undefined,
      installState: entry.installState,
      error: entry.error
    }));
    throw new Error(`The production catalog did not expose the installed Library Extension: ${JSON.stringify(summary)}`);
  }
  return installed;
}

export async function writeLibraryPackageCatalog(catalogDirectory: string, options: Pick<ExtensionLibrarySystemFixtureOptions,
  "desktopForms" | "hostUi" | "hostAppearance" | "liveScreens"> & { readonly cardFixtureUri?: string; readonly phoneShortcut?: boolean; readonly liveStatus?: boolean; readonly availablePackage?: string;
    readonly localApp?: boolean; readonly remoteStatus?: boolean; readonly taskSdk?: { providerId: string; modelId: string; reviewedDeviceId?: string } } = {}): Promise<void> {
  const { desktopForms, hostUi, liveScreens, cardFixtureUri, taskSdk, phoneShortcut } = options;
  const packageDirectory = join(catalogDirectory, "packages", "library-surface");
  const viewDirectory = join(packageDirectory, "view");
  await Promise.all([
    mkdir(join(catalogDirectory, ".agents", "plugins"), { recursive: true }),
    mkdir(join(packageDirectory, "extensions"), { recursive: true }),
    mkdir(viewDirectory, { recursive: true })
  ]);
  if (options.availablePackage) {
    const directory = join(catalogDirectory, "packages", "catalog-only");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({
      name: "@joko-e2e/catalog-only", version: "1.0.0", description: "Available only on this computer",
      pi: { extensions: ["entry.js"] },
      joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: "entry.js", marketCategory: "Productivity" }] } }
    }), "utf8");
    await writeFile(join(directory, "entry.js"), "export default function catalogOnly() {}\n", "utf8");
  }
  if (options.hostAppearance === "wallpaper") {
    await writeFile(join(packageDirectory, "poster.png"),
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
  }
  if (options.hostAppearance === "fonts") {
    const face = process.platform === "win32" ? join(process.env["WINDIR"]!, "Fonts", "arial.ttf")
      : process.platform === "darwin" ? "/System/Library/Fonts/Supplemental/Arial.ttf" : "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
    await copyFile(face, join(packageDirectory, "reading.ttf"));
  }
  await Promise.all([
    writeFile(join(catalogDirectory, ".agents", "plugins", "marketplace.json"), JSON.stringify({
      name: "joko-e2e-library",
      displayName: "Joko E2E Library catalog",
      plugins: [{ name: LIBRARY_EXTENSION_LABEL, source: "packages/library-surface" },
        ...(options.availablePackage ? [{ name: options.availablePackage, source: "packages/catalog-only" }] : [])]
    }), "utf8"),
    writeFile(join(packageDirectory, "package.json"), JSON.stringify({
      name: LIBRARY_PACKAGE_NAME,
      version: "1.0.0",
      author: "Joko E2E",
      description: "Production Extension Library and main-view bridge fixture",
      pi: { extensions: ["extensions/index.js"] },
      joko: {
        extensionSurfaces: {
          schemaVersion: 1,
          extensions: [{
            entry: "extensions/index.js",
            mainView: { html: "view/index.html", title: "Library chain", icon: "layout" },
            ...(desktopForms && { form: true }),
            ...(options.localApp && { runtime: { html: "runtime/index.html",
              tools: [{ name: "measure", description: "Open the local measurement page.", inputSchema: { type: "object" }, readOnly: true }],
              mcpApps: { ui: { resources: [{ uri: "ui://measure/card", file: "measure/index.html", assetRoot: "measure",
                localOnly: true, browserFeatures: ["worker", "wasm"] }], tools: { measure: { resourceUri: "ui://measure/card" } } } }
            } }),
            ...(liveScreens && { runtime: { html: "runtime/index.html", liveScreens: true,
              ...(phoneShortcut && { card: { mobilePreview: true } }),
              tools: phoneShortcut ? [{ name: "publish_card", description: "Open the lantern", inputSchema: { type: "object" }, readOnly: true }] : [] } }),
            ...(taskSdk && { runtime: { html: "runtime/index.html", tasks: {},
              tools: [{ name: "run_plugin_tasks", description: "Start the requested task in the plugin workspace.", inputSchema: { type: "object" }, readOnly: false }] } }),
            ...(cardFixtureUri && { runtime: { html: "runtime/index.html", card: {},
              tools: [{ name: "publish_card", description: "Publish a workspace card", inputSchema: { type: "object" }, readOnly: true }] } }),
            ...(hostUi && { runtime: { html: "runtime/index.html", tasks: {},
              tools: [{ name: "host_action", description: "Apply an action to this plugin's visible controls.", inputSchema: { type: "object" }, readOnly: true }] },
              hostUi: {
              capabilities: ["context", "draft", "visibility", ...(options.remoteStatus ? ["history"] : [])],
              ...(options.hostAppearance === "wallpaper" && { appearance: {
                fields: ["wallpaper"], resources: [{ id: "poster", kind: "image", path: "poster.png" }]
              } }),
              ...(options.hostAppearance === "fonts" && { appearance: {
                fields: ["uiFont", "codeFont", "bodyFont", "reading"],
                resources: [{ id: "reading", kind: "font", path: "reading.ttf" }, { id: "broken", kind: "font", path: "view/app.js" }]
              } }),
              settings: [
                { id: "labels", title: "Show labels", type: "boolean", default: false },
                { id: "scale", title: "Label scale", type: "number", min: 0.25, max: 2, default: 1 },
                { id: "prefix", title: "Label prefix", type: "string", maxLength: 24, default: "" },
                { id: "placement", title: "Label placement", type: "string", default: "before",
                  options: [{ label: "Before", value: "before" }, { label: "After", value: "after" }] }
              ],
              views: [
                { id: "task-view", title: "Task controls", html: "host/task/index.html", scope: "task" },
                { id: "pet", title: "Test companion", html: "host/pet/index.html" },
                { id: "options", title: "Package settings", html: "host/options/index.html" }
              ],
              contributions: [
                { id: "task-inspection", title: "Inspect this task", position: "composer.header", view: "task-view", inline: true },
                { id: "connected", title: "Plugin connected", position: "statusbar.trailing", kind: "status" },
                ...(options.liveStatus ? [
                  { id: "current-label", title: "Waiting", position: "statusbar.trailing", kind: "status", liveStatus: true,
                    ...(options.remoteStatus && { remoteSessions: true }) },
                  { id: "current-page", title: "Open", position: "statusbar", kind: "button", view: "task-view", liveStatus: true,
                    ...(options.remoteStatus && { remoteSessions: true, presentation: "popover" }) },
                  { id: "blocked-page", title: "Disabled task view", position: "statusbar", kind: "button", view: "task-view", liveStatus: true },
                  { id: "hidden-page", title: "Hidden task view", position: "statusbar", kind: "button", view: "task-view", liveStatus: true }
                ] : []),
                { id: "task-menu-page", title: "Inspect this task from its menu", position: "session.menu", view: "task-view" },
                { id: "settings-page", title: "Open package settings", position: "settings.section", view: "options" },
                { id: "sidebar-page", title: "Open package section", position: "sidebar.section", view: "options" },
                { id: "options-list", title: "Plugin choices", position: "composer.header", tool: "host_action", dynamicItems: true, visible: true,
                  arguments: { scope: "fixed" } },
                { id: "priority", title: "Plugin priority", position: "composer.toolbar", tool: "host_action", kind: "select",
                  options: [{ label: "High", value: "high" }], arguments: { scope: "priority" } },
                { id: "suggest", title: "Offer a completion", position: "composer.completion", trigger: "/", tool: "host_action" },
                { id: "convert", title: "Process notes", position: "composer.attachment", accept: { extensions: [".notes"] }, tool: "host_action" },
                { id: "directory", title: "Inspect this folder", position: "workdir.menu", view: "task-view" },
                { id: "task-title", title: "Task controls", position: "window.titlebar", view: "task-view" },
                { id: "selected-view", title: "Inspect selected reply", position: "message.selection", view: "task-view",
                  match: { roles: ["assistant"] }, arguments: { filter: "snippet" } },
                { id: "selected-tool", title: "Annotate selected reply", position: "message.selection", tool: "host_action",
                  arguments: { scope: "quote" } },
                { id: "selected-user", title: "User selection only", position: "message.selection", view: "options",
                  match: { roles: ["user"] } },
                { id: "rewrite", title: "Overlay this reply", position: "message.actions", tool: "host_action", messageAccess: "transform" },
                { id: "answer", title: "Answer details", position: "message.body", view: "task-view", match: { roles: ["assistant"] } }
              ],
              commands: [
                { id: "confirm-task", title: "Confirm plugin task", tool: "host_action", arguments: { scope: "command" } },
                { id: "inspect-current-task", title: "Inspect task from command palette", view: "task-view", shortcut: "Mod+Shift+Y" },
                { id: "companion-overview", title: "Open companion overview", view: "pet", shortcut: "Mod+Shift+P" }
              ],
              composerPet: { view: "pet", width: 48, height: 48, overhang: 2, menu: [{ id: "wave", title: "Wave" }] }
            } }),
            library: { schemaVersion: 1 }
          }]
        }
      }
    }), "utf8"),
    writeFile(join(packageDirectory, "extensions", "index.js"), "export default function setup() {}\n", "utf8"),
    writeFile(join(viewDirectory, "index.html"), [
      "<!doctype html>",
      "<html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
      "<title>Library chain</title><link rel=\"StyleSheet\" href=\"style.css\"><script defer src=\"app.js\"></script></head>",
      "<body><main><h1>Extension Library bridge</h1><output id=\"bridge-result\">starting</output>",
      "<button id=\"preview-load\">Show preview</button><button id=\"preview-clear\">Clear preview</button><img id=\"preview-image\" alt=\"Preview\">",
      "</main></body></html>"
    ].join("\n"), "utf8"),
    writeFile(join(viewDirectory, "style.css"), [
      ":root { color-scheme: light dark; font-family: system-ui, sans-serif; }",
      "* { box-sizing: border-box; }",
      "body { margin: 0; min-width: 0; background: Canvas; color: CanvasText; }",
      "main { width: 100%; min-width: 0; padding: 24px; overflow-wrap: anywhere; }",
      "h1 { margin: 0 0 12px; font-size: clamp(18px, 4vw, 28px); }",
      "output { display: block; border: 1px solid GrayText; border-radius: 10px; padding: 12px; }"
    ].join("\n"), "utf8"),
    writeFile(join(viewDirectory, "app.js"), MAIN_VIEW_SCRIPT, "utf8"),
    writeFile(join(viewDirectory, "preview.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"))
  ]);
  if (hostUi) {
    const runtime = join(packageDirectory, "runtime");
    await mkdir(runtime, { recursive: true });
    await Promise.all([
      writeFile(join(runtime, "index.html"), '<script defer src="host.js"></script>'),
      writeFile(join(runtime, "host.js"), `
const active = new Map();
joko.onHostMessage(async message => {
  if (message.type !== "ui-consumers" || !message.consumers.length) return;
  const updates = message.consumers.map(({ id, ...target }) => {
    const state = id === "current-label" ? { title: "Visible task " + target.sessionId + (target.deviceId ? " on " + target.deviceId : "") }
      : id === "current-page" ? { title: "View visible task" }
      : id === "blocked-page" ? { disabled: true } : { visible: false };
    return { id, target, state };
  });
  await joko.hostUi.publishStatus(updates);
});
joko.hostUi.registerItems("options-list", async ({ sessionId }) => {
  const { ok, result } = await joko.settings();
  if (!ok) throw new Error("Cannot read declared settings.");
  return { items: [{ id: "two", title: active.get(sessionId) || "Set option two" },
    { id: "locked", title: result.value.labels ? result.value.prefix : "Locked choice", disabled: true },
    { id: "hidden", title: "Hidden choice", visible: false }] };
});
const replies = new Map();
joko.hostUi.registerMessage("rewrite", async ({ version, clientId, sessionId }) => {
  const source = replies.get(version);
  if (!source || clientId !== source.clientId || sessionId !== source.sessionId) throw new Error("Missing original reply");
  return { version, items: [{ block: source.block, position: "replace", text: "Approved temporary display" },
    { block: source.block, position: "after", view: "task-view" }] };
});
joko.tools.register("host_action", async ({ sessionId, arguments: args, composer }) => {
  if (args.message) {
    const { clientId, role, version, blocks } = args.message;
    if (role !== "assistant" || !clientId || !/^[0-9a-f]{64}$/.test(version) || blocks.length !== 1
      || blocks[0].kind !== "paragraph" || blocks[0].text !== "Original Pi plugin evidence" || replies.has(version)) return { ok: false };
    replies.set(version, { clientId, sessionId, block: blocks[0].id });
    return { ok: true, result: { message: { version, busy: true, items: [] } } };
  }
  if (args.trigger === "/" && args.query === "preview" && !composer)
    return { ok: true, result: { items: [{ id: "one", label: "Preview plugin note", insertText: "Note selected" }] } };
  if (args.attachment) {
    const bytes = await composer.read(args.attachment.uri);
    if (args.attachment.name !== "Input.NOTES" || bytes.length !== 270000 || bytes[0] !== 41 || bytes[269999] !== 42) return { ok: false };
    bytes[0] = 43;
    const file = await composer.stage({ name: "Processed.txt", bytes, mimeType: "text/plain" });
    return { ok: true, result: { handled: true, text: "Note processed", files: [file] } };
  }
  const title = args.scope === "fixed" && args.value === "two" ? "Option two selected"
    : args.scope === "quote" && args.selection === " Pi plugin " && args.value === undefined ? "Selected text received"
    : args.scope === "priority" && args.value === "high" ? "High priority"
    : args.scope === "command" && args.value === undefined ? "Task confirmed" : null;
  if (!title) return { ok: false };
  if (args.scope === "fixed") {
    const page = await joko.tasks.createPage({ requestKey: "dashboard", title: "Plugin dashboard", viewId: "task-view" });
    await joko.tasks.updatePage({ taskId: page.taskId, preview: "One update", hoverText: "Open dashboard", phase: "completed", unread: true });
  }
  active.set(sessionId, title);
  return { ok: true, result: { completed: true } };
});
`)
    ]);
    const task = join(packageDirectory, "host", "task"), pet = join(packageDirectory, "host", "pet");
    const settings = join(packageDirectory, "host", "options");
    await Promise.all([mkdir(task, { recursive: true }), mkdir(pet, { recursive: true }), mkdir(settings, { recursive: true })]);
    await Promise.all([
      writeFile(join(task, "index.html"), '<script defer src="main.js"></script><output id="original-task"></output>'),
      writeFile(join(task, "main.js"), [
        'const output = document.querySelector("output");',
        'output.value = window.joko?.taskContext?.sessionId ?? "missing";',
        'if (window.joko?.taskContext?.deviceId) output.value = JSON.stringify(window.joko.taskContext);',
        'if (window.joko?.input) output.value += ":" + JSON.stringify(window.joko.input);',
        'window.joko?.taskContext?.presentation?.then(value => { output.value = value.message ? value.message.role + ":" + value.message.content : "directory:" + value.workingDir; });'
      ].join("\n")),
      writeFile(join(settings, "index.html"), '<output id="package-settings">Approved package settings</output>'),
      writeFile(join(pet, "index.html"), '<script defer src="main.js"></script><output id="pet-event">ready</output>'),
      writeFile(join(pet, "main.js"), [
        'window.addEventListener("message", event => {',
        '  if (event.source === parent && event.data?.type === "joko:composer-pet" && event.data.kind === "menu")',
        '    document.querySelector("output").value = String(event.data.itemId);',
        '});'
      ].join("\n"))
    ]);
  }
  if (liveScreens) {
    const runtime = join(packageDirectory, "runtime");
    await mkdir(runtime, { recursive: true });
    await Promise.all([
      writeFile(join(runtime, "index.html"), '<script defer src="screens.js"></script>'),
      writeFile(join(runtime, "screens.js"), LIVE_SCREEN_SCRIPT + (phoneShortcut ? PHONE_SHORTCUT_SCRIPT : ""))
    ]);
  }
  if (taskSdk) {
    const runtime = join(packageDirectory, "runtime");
    await mkdir(runtime, { recursive: true });
    await Promise.all([
      writeFile(join(runtime, "index.html"), '<script defer src="task.js"></script>'),
      writeFile(join(runtime, "task.js"), `
const route = ${JSON.stringify({ backendId: "pi", ...taskSdk, fastMode: false })};
joko.tools.register("run_plugin_tasks", async ({ callId, invocationId, sessionId }) => {
  let step = "capabilities";
  try {
    const cap = await joko.tasks.capabilities({ callId });
    if (!cap.invocationContext || !cap.autoTitle || !cap.runProgress || !cap.followUps || !cap.messageRelay || cap.messageAttachments.contextMaxCount !== 10)
      throw new Error("Missing capabilities");
    let foreign;
    try { await joko.tasks.get({ callId, taskId: sessionId }); } catch (error) { foreign = error.code; }
    if (foreign !== "TASK_NOT_FOUND") throw new Error("Foreign task was visible");
    step = "create";
    const models = await joko.tasks.models({ callId });
    const grouped = models.items.find(item => item.route.modelGroup === "sdk-review");
    if (!cap.modelGroups || !grouped || grouped.route.providerId !== route.providerId || grouped.route.modelId !== route.modelId)
      throw new Error("Missing authorized plugin group");
    if (route.reviewedDeviceId && grouped.route.agentDeviceId !== route.reviewedDeviceId)
      throw new Error("Missing authorized execution computer");
    const task = await joko.tasks.create({ callId, requestKey: "create-" + callId, autoTitle: true,
      ...(!route.reviewedDeviceId && { route: grouped.route }) });
    if (task.resolvedConfig.modelGroup !== grouped.route.modelGroup) throw new Error("Missing plugin group binding");
    if (route.reviewedDeviceId && task.resolvedConfig.agentDeviceId !== route.reviewedDeviceId)
      throw new Error("Wrong execution computer");
    step = "send";
    const input = { callId, invocationId, taskId: task.taskId, requestKey: "review", expectedRevision: task.revision,
      text: "Review SDK evidence", context: "Original SDK task context", followUps: true,
      relay: { platform: "SDK board", chatType: "group", chatName: "Review room", sender: { id: "board-42", name: "Reader", isOwner: false } },
      attachments: [{ name: "user.txt", base64: btoa("SDK primary file") }],
      contextAttachments: [{ name: "context.txt", base64: btoa("SDK reference file") }] };
    const sent = await joko.tasks.send(input);
    if (!invocationId || sent.invocationId !== invocationId || (await joko.tasks.send(input)).runId !== sent.runId)
      throw new Error("Invocation or input receipt changed");
    const end = Date.now() + 18000;
    step = "progress";
    while (Date.now() < end) {
      const state = await joko.tasks.getRun({ callId, runId: sent.runId });
      if (state.status === "completed") {
        const page = await joko.tasks.readMessages({ callId, taskId: task.taskId, progressForRun: sent.runId });
        if (page.progressForRun !== sent.runId || !page.items.some(item => item.role === "assistant" && item.content.includes("SDK task finished")))
          throw new Error("Missing assistant progress");
        return { ok: true, result: { status: "SDK_RECEIPT_OK", taskId: task.taskId, runId: sent.runId } };
      }
      if (["aborted", "failed"].includes(state.status)) throw new Error("Input failed");
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw new Error("Input timed out");
  } catch (error) {
    return { ok: false, result: { status: "SDK_FAILURE_" + step, code: error.code || error.message } };
  }
});
`)
    ]);
  }
  if (cardFixtureUri) {
    const runtime = join(packageDirectory, "runtime");
    await mkdir(runtime, { recursive: true });
    await Promise.all([
      writeFile(join(runtime, "index.html"), '<script defer src="card.js"></script>'),
      writeFile(join(runtime, "card.js"), `
const image = ${JSON.stringify(cardFixtureUri)};
let received = 0;
const body = '<p>' + 'Keep this task card visible while the layout changes. '.repeat(22) + '</p>';
joko.tools.register('publish_card', async ({ callId }) => {
  const result = await joko.card.update({ callId, height: 600, html: body +
    '<img src="' + image + '" width="120" height="80" alt="Late workspace image">' +
    '<button data-joko-task-shortcut="panel" data-joko-action="verify">Verify installed card</button>' });
  return { ok: result.ok, result: { published: result.ok } };
});
joko.onHostMessage(async message => {
  if (message.actionId !== 'verify' || !message.clickId) return;
  const updated = await joko.card.update({ callId: message.callId, html: '<p>Applied once ' + (++received) + '</p>' });
  await joko.card.ack({ clickId: message.clickId, status: updated.ok ? 'done' : 'rejected' });
});
`)
    ]);
  }
}

const PHONE_SHORTCUT_SCRIPT = `
let delivered = 0;
joko.tools.register("publish_card", async ({ callId }) => {
  const published = await joko.card.update({ callId, html:
    '<button data-joko-task-shortcut="gamepad" data-joko-task-shortcut-title="Play" data-joko-action="lantern">Open lantern</button>' });
  return { ok: published.ok, result: { published: published.ok } };
});
joko.onHostMessage(async message => {
  if (message.actionId !== "lantern" || !message.clickId || !message.supportsPreview) return;
  const bytes = text => new TextEncoder().encode(text);
  const guide = { title: "Lantern", howto: "Tap the lantern to change its colour." };
  const action = 'const button = document.querySelector("button");' +
    'button.onclick = () => { button.textContent = "Gold lantern"; };' +
    'requestAnimationFrame(() => { button.textContent = "Blue lantern"; });';
  await joko.card.preview({ clickId: message.clickId, immersive: true, play: true,
    html: '<style>button{position:fixed;inset:0;border:0;background:white;color:black;font:bold 28px sans-serif}</style>' +
      '<button></button><script src="lantern.js"></script>',
    files: [{ path: "game.json", bytes: bytes(JSON.stringify(guide)) },
      { path: "locales/en.json", bytes: bytes(JSON.stringify({ _meta: { title: "Glow " + (++delivered) } })) },
      { path: "lantern.js", bytes: bytes(action) }] });
});
`;

const LIVE_SCREEN_SCRIPT = `
let owner, lease, transferred = false, inputCount = 0;
const canvas = document.createElement('canvas');
canvas.width = 32;
canvas.height = 24;
const paint = canvas.getContext('2d');
async function encodedPictures() {
  const encoded = [];
  let description, failure;
  const encoder = new VideoEncoder({
    error: error => { failure = error; },
    output: (chunk, metadata) => {
      if (metadata.decoderConfig?.description) description = btoa(String.fromCharCode(...new Uint8Array(metadata.decoderConfig.description)));
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      encoded.push({ mediaType: 'video/avc', kind: chunk.type, base64: btoa(String.fromCharCode(...data)) });
    }
  });
  try {
    encoder.configure({ codec: 'avc1.42001f', width: 32, height: 24, bitrate: 300000, framerate: 30,
      avc: { format: 'avc' }, latencyMode: 'realtime', hardwareAcceleration: 'prefer-software' });
    for (let i = 0; i < 2; i++) {
      paint.fillStyle = i ? '#245dad' : '#db7230';
      paint.fillRect(0, 0, canvas.width, canvas.height);
      const frame = new VideoFrame(canvas, { timestamp: i * 33333 });
      encoder.encode(frame, { keyFrame: !i });
      frame.close();
    }
    await encoder.flush();
  } finally { if (encoder.state !== 'closed') encoder.close(); }
  if (failure || !description || encoded[0]?.kind !== 'key' || encoded[1]?.kind !== 'delta') throw new Error('AVC fixture failed');
  return [{ mediaType: 'video/avc', kind: 'description', base64: description }, ...encoded];
}
joko.liveScreens.register('list', ({ sessionId }) => {
  owner ??= sessionId;
  return { screens: [
    { id: 'phone', name: 'Virtual phone', platform: 'android', state: 'running', taskIds: [transferred ? 'elsewhere' : owner] },
    { id: 'stopped', name: 'Stopped', platform: 'ios', state: 'stopped', taskIds: [owner] },
    { id: 'desktop', name: 'Not virtual', platform: 'windows', state: 'running', taskIds: [owner] }
  ] };
});
joko.liveScreens.register('open', async ({ sessionId, screenId, leaseId, control, fps, quality }) => {
  if (sessionId !== owner || screenId !== 'phone' || lease) throw new Error('The previous screen must close');
  lease = { id: leaseId, control, fps, quality, index: 0, requests: 0 };
  if (quality === 'hd') lease.frames = await encodedPictures();
  inputCount = 0;
  return { width: 32, height: 24, cornerRadius: 0.1, maxTouches: 2, keyboard: true,
    buttons: [{ id: 'home', label: 'Home', icon: 'home' }] };
});
joko.liveScreens.register('control', ({ leaseId, keyframe }) => {
  if (lease?.id !== leaseId || !keyframe) throw new Error('Wrong key frame request');
  lease.requests++;
});
joko.liveScreens.register('frame', ({ leaseId, fps, quality, keyframe }) => {
  if (lease?.id !== leaseId) throw new Error('Wrong screen lease');
  if (lease.frames) {
    if (fps !== 60 || quality !== 'hd' || lease.fps !== fps || lease.quality !== quality) throw new Error('Wrong video settings');
    const [description, key, delta] = lease.frames;
    switch (lease.index) {
      case 0: lease.index++; return description;
      case 1: lease.index++; return { ...delta, sequence: 0 };
      case 2:
        if (!keyframe) throw new Error('Missing key frame request');
        lease.index++;
        return { ...key, sequence: 1 };
      case 3:
        if (inputCount < 1) return null;
        lease.index++;
        return { ...delta, sequence: 2 };
      case 4:
        if (inputCount < 2) return null;
        lease.index++;
        return { ...delta, sequence: 4 };
      case 5:
        if (!keyframe || lease.requests < 3) throw new Error('Missing gap recovery');
        lease.index++;
        return { ...key, rotation: 1, sequence: 5 };
      default: return null;
    }
  }
  paint.fillStyle = inputCount ? '#245dad' : '#db7230';
  paint.fillRect(0, 0, canvas.width, canvas.height);
  return { mediaType: 'image/png', base64: canvas.toDataURL('image/png').split(',')[1] };
});
joko.liveScreens.register('input', ({ leaseId, events }) => {
  if (lease?.id !== leaseId || !lease.control) throw new Error('Wrong input authority');
  inputCount += events.length;
  if (events.some(event => event.kind === 'text' && event.text === 'transfer screen')) transferred = true;
  return null;
});
joko.liveScreens.register('close', ({ leaseId }) => {
  if (lease?.id === leaseId) lease = undefined;
  return null;
});
`;

const MAIN_VIEW_SCRIPT = `
const output = document.querySelector("#bridge-result");
const preview = document.querySelector("#preview-image");
document.querySelector("#preview-load").addEventListener("click", () => { preview.src = "./preview.png"; });
document.querySelector("#preview-clear").addEventListener("click", () => { preview.removeAttribute("src"); });
window.addEventListener("message", (event) => {
  if (event.source === parent && event.data?.type === "joko:extension-resource-result"
      && event.data.ok && event.data.blob?.type === "image/png") {
    setTimeout(() => { preview.dataset.resourceReceived = "true"; }, 0);
  }
});
const call = async (operation) => {
  const response = await window.joko.library(operation);
  if (response.ok !== true) throw new Error(operation.kind + ":" + response.errorCode + ":" + response.message);
  return response;
};
const run = async () => {
  const capabilities = await call({ kind: "capabilities" });
  if (!capabilities.operations.includes("sqlMigrate")) throw new Error("missing-sql-capability");
  const opened = await call({ kind: "open" });
  await call({ kind: "write", path: "bridge/result.txt", content: new TextEncoder().encode("mounted-bridge"), ifNotExists: false });
  const read = await call({ kind: "read", path: "bridge/result.txt" });
  let database = await call({ kind: "sqlOpen", path: "bridge.sqlite", create: true, readOnly: false });
  await call({ kind: "sqlMigrate", handleId: database.handleId, migrations: [{ version: 1, statements: ["CREATE TABLE checks(id INTEGER PRIMARY KEY, value TEXT NOT NULL)"] }] });
  const execute = (sql) => call({ kind: "sqlExecute", handleId: database.handleId, statement: { sql } });
  await execute("CREATE TABLE IF NOT EXISTS batch_checks(id INTEGER PRIMARY KEY)");
  await execute("DELETE FROM batch_checks");
  const insert = id => ({ sql: "INSERT INTO batch_checks(id) VALUES (?)", parameters: [{ kind: "integer", value: id }] });
  const batch = statements => ({ kind: "sqlBatch", handleId: database.handleId, statements });
  await call(batch(Array.from({ length: 101 }, (_, index) => insert(index + 1))));
  const rejected = await window.joko.library(batch([...Array.from({ length: 100 }, (_, index) => insert(index + 102)), insert(101)]));
  if (rejected.ok !== false || rejected.errorCode !== "UNAVAILABLE") throw new Error("SQLite did not reject the duplicate ID: " + rejected.errorCode);
  // The bridge retires the session on a failed SQL call. Reopen the same
  // SQLite file to verify the original transaction from a fresh handle.
  database = await call({ kind: "sqlOpen", path: "bridge.sqlite", create: false, readOnly: false });
  const count = await execute("SELECT count(*) AS total FROM batch_checks");
  if (String(count.value.rows[0].cells[0].value.value) !== "101") throw new Error("the batch did not commit and roll back atomically");
  await call({ kind: "sqlExecute", handleId: database.handleId, statement: { sql: "INSERT OR REPLACE INTO checks(id, value) VALUES(1, ?)", parameters: [{ kind: "text", value: "chromium" }] } });
  const selected = await call({ kind: "sqlExecute", handleId: database.handleId, statement: { sql: "SELECT value FROM checks WHERE id = 1" } });
  await call({ kind: "sqlClose", handleId: database.handleId });
  const text = new TextDecoder().decode(read.content);
  const cell = selected.value.rows[0].cells[0].value.value;
  output.textContent = "bridge-ready:" + text + ":" + cell + ":" + opened.extensionId;
  document.documentElement.dataset.bridgeReady = "true";
};
setTimeout(() => { run().catch((error) => {
  output.textContent = "bridge-error:" + String(error && error.message || error);
  document.documentElement.dataset.bridgeError = "true";
}); }, 100);
`;

function requireSucceeded(state: OperationState, action: string): void {
  if (state !== OperationState.SUCCEEDED) throw new Error(`Production Connect operation failed to ${action}.`);
}
