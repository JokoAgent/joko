import { mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { create, fromBinary, fromJsonString } from "@bufbuild/protobuf";
import { AppServerHost, createCodexAdapter } from "@joko/adapter-codex";
import { FakeCodexAppServer } from "@joko/adapter-codex/testing";
import { Code } from "@connectrpc/connect";
import { EntityKind, OperationMutationSchema, OperationState, RemoteHostDirectoryKind, RunState, WorkspaceEntryListingPolicy,
  WriteWorkspaceTextFileRequestSchema, WriteWorkspaceTextFileResponseSchema, type WriteWorkspaceTextFileRequest } from "@joko/contracts";
import { RemoteHostRegistry } from "@joko/orchestrator";
import { sshHostKeyFingerprint, Ssh2ResolvedAgentAuthConnector } from "@joko/remote-ssh";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser, type Page } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("renders ordinary draw.io files offline in a fresh sandbox after a failed preview", { timeout: 60_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "workspace.files", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    await Promise.all([
      writeFile(join(fixture.workspaceDirectory, "broken.drawio"), "<mxfile"),
      writeFile(join(fixture.workspaceDirectory, "architecture.drawio"), `<mxfile><diagram id="page-1" name="Page 1">
        <mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
        <mxCell id="2" value="Preview node" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="50" as="geometry"/></mxCell>
        </root></mxGraphModel></diagram></mxfile>`)
    ]);
    const manager = await fixture.pair("Draw.io owner");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Preview diagrams"
    })));
    const origin = new URL(fixture.baseUrl).origin;
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    const outsideRequests: string[] = [];
    const browserErrors: string[] = [];
    page.on("pageerror", error => browserErrors.push(error.message));
    page.on("console", message => { if (message.type() === "error") browserErrors.push(message.text()); });
    await page.route(url => /^https?:$/u.test(url.protocol) && url.origin !== origin, route => {
      const request = route.request();
      if (request.serviceWorker() === null && request.frame().url() === "about:srcdoc") outsideRequests.push(request.url());
      return route.abort();
    });
    await pairFilesBrowser(page, fixture, sessionId, "Draw.io Browser");
    const row = (file: string) => page.locator(`[data-workspace-tree-row][data-relative-path="${file}"]`);
    await row("broken.drawio").click();
    await page.locator(".workspace-drawio-preview__fallback").waitFor();

    await row("architecture.drawio").click();
    const frame = page.locator('.workspace-drawio-preview iframe[title="architecture.drawio"]');
    await frame.contentFrame().getByText("Preview node", { exact: true }).waitFor().catch(error => {
      throw new Error(`The isolated draw.io preview did not render. Browser errors: ${browserErrors.join(" | ")}`, { cause: error });
    });
    expect(await frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(await frame.getAttribute("srcdoc")).not.toContain("Preview node");
    expect(await frame.evaluate(element => (element as HTMLIFrameElement).contentDocument === null)).toBe(true);
    expect(await page.evaluate(() => "GraphViewer" in window)).toBe(false);
    expect(outsideRequests).toEqual([]);
  } finally {
    await browser?.close();
    await fixture?.close();
  }
});

mountedIt("uses the document palette for focused and unfocused workspace selections and native editor panels", { timeout: 90_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities,
    { key: "workspace.files", supported: true }, { key: "workspace.files.write", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    await writeFile(join(fixture.workspaceDirectory, "colors.ts"), "marker\nmarker\n");
    const manager = await fixture.pair("Editor manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Editor theme"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", colorScheme: "dark", viewport: { width: 1440, height: 960 } });
    await pairFilesBrowser(page, fixture, sessionId, "Editor browser");
    await page.locator('[data-workspace-tree-row][data-relative-path="colors.ts"]').click();
    const root = page.locator(".workspace-files-route__document .cm-editor"), editor = root.locator(".cm-content");
    const paletteMatches = (selector: string, property: string, token: string) => root.evaluate((root, { selector, property, token }) => {
      const element = root.querySelector(selector);
      if (!element) return false;
      const probe = document.createElement("span");
      root.parentElement!.append(probe);
      try {
        probe.style.color = token;
        return getComputedStyle(element).getPropertyValue(property) === getComputedStyle(probe).color;
      } finally { probe.remove(); }
    }, { selector, property, token });
    for (const theme of ["dark", "system"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await editor.focus(); await editor.press("Home"); await editor.press("Shift+End");
      await root.locator(".cm-selectionMatch").first().waitFor({ state: "attached" });
      await expect.poll(() => paletteMatches(".cm-selectionBackground", "background-color", "color-mix(in srgb, var(--accent) 28%, transparent)")).toBe(true);
      expect(await paletteMatches(".cm-selectionMatch", "background-color", "color-mix(in srgb, var(--accent) 16%, transparent)")).toBe(true);
      await editor.press(process.platform === "darwin" ? "Meta+Alt+g" : "Control+Alt+g");
      const field = root.locator('.cm-panel input[name="line"]');
      await field.waitFor();
      await expect.poll(() => paletteMatches(".cm-selectionBackground", "background-color", "color-mix(in srgb, var(--accent) 18%, transparent)")).toBe(true);
      expect(await paletteMatches(".cm-panel", "background-color", "var(--surface-raised)")).toBe(true);
      expect(await paletteMatches(".cm-textfield", "color", "var(--text)")).toBe(true);
      expect(await paletteMatches(".cm-button", "background-color", "var(--surface)")).toBe(true);
      await field.press("Escape");
      await field.waitFor({ state: "detached" });
    }
    expect(await editor.innerText()).toContain("marker\nmarker");
  } finally { await browser?.close(); await fixture?.close(); }
});

mountedIt("shows a contrasting model maximize control and the dark image matte on the system theme", { timeout: 90_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "workspace.files", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined, browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    await writeFile(join(fixture.workspaceDirectory, "triangle.gltf"), JSON.stringify({
      asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      bufferViews: [{ buffer: 0, byteLength: positions.length }],
      buffers: [{ byteLength: positions.length, uri: "data:application/octet-stream;base64," + positions.toString("base64") }]
    }));
    await writeFile(join(fixture.workspaceDirectory, "transparent.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64"));
    const manager = await fixture.pair("Media owner");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Media appearance"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const page = await browser.newPage({ locale: "en-US", colorScheme: "dark", viewport: { width: 1440, height: 960 } });
    const modelErrors: string[] = [];
    page.on("pageerror", error => modelErrors.push(error.message));
    page.on("console", message => { if (message.type() === "error") modelErrors.push(message.text()); });
    await pairFilesBrowser(page, fixture, sessionId, "Media browser");
    const setTheme = (theme: string) => page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await setTheme("light");
    await page.locator('[data-workspace-tree-row][data-relative-path="triangle.gltf"]').click();
    await page.locator('.workspace-model-viewer[data-load-state="ready"]').waitFor({ timeout: 15_000 }).catch(error => {
      throw new Error(`The glTF preview did not load. ${modelErrors.join(" | ")}`, { cause: error });
    });
    const paint = await page.locator(".workspace-file-body__model-open").evaluate(button => {
      const context = document.createElement("canvas").getContext("2d")!;
      const luminance = (color: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const pixel = context.getImageData(0, 0, 1, 1).data;
        if (pixel[3] !== 255) throw new Error(`Expected an opaque model control color, received ${color}`);
        const linear = (channel: number) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        return 0.2126 * linear(pixel[0]! / 255) + 0.7152 * linear(pixel[1]! / 255) + 0.0722 * linear(pixel[2]! / 255);
      };
      const backgroundColor = getComputedStyle(button).backgroundColor, iconColor = getComputedStyle(button.querySelector("svg")!).stroke;
      const background = luminance(backgroundColor), foreground = luminance(iconColor);
      return { backgroundColor, iconColor, contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05) };
    });
    expect(paint.contrast, `${paint.iconColor} on ${paint.backgroundColor}`).toBeGreaterThanOrEqual(3);
    await page.locator('[data-workspace-tree-row][data-relative-path="transparent.png"]').click();
    const preview = page.locator(".workspace-file-body__image-open > img");
    const matte = () => preview.evaluate(async image => {
      await (image as HTMLImageElement).decode();
      return getComputedStyle(image).backgroundColor;
    });
    const light = await matte();
    await setTheme("dark");
    const dark = await matte();
    expect(dark).not.toBe(light);
    await setTheme("system");
    expect(await matte()).toBe(dark);
  } finally { await browser?.close(); await fixture?.close(); }
});

mountedIt("follows edited Markdown headings across the wide Files rail, narrow outline and Find", { timeout: 60_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities,
    { key: "workspace.files", supported: true }, { key: "workspace.files.write", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    const path = join(fixture.workspaceDirectory, "outline.md");
    await writeFile(path, "# Original\n\n## Second\n\n## Last\n");
    const manager = await fixture.pair("Outline manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Markdown outline"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1920, height: 900 } });
    await pairFilesBrowser(page, fixture, sessionId, "Outline editor");
    await page.locator('[data-workspace-tree-row][data-relative-path="outline.md"]').click();
    const body = page.locator(".workspace-files-route__document");
    const editor = body.locator(".workspace-file-editor-pane .cm-content");
    const rail = body.locator(".workspace-markdown-outline[data-rail]");
    const toggle = body.getByRole("button", { name: "Outline", exact: true });
    const first = body.getByRole("button", { name: "New title", exact: true });
    await rail.getByRole("button", { name: "Original", exact: true }).waitFor();
    expect(await rail.evaluate(node => node.getBoundingClientRect().left >=
      node.parentElement!.querySelector(".workspace-file-body__source")!.getBoundingClientRect().right - 1)).toBe(true);
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText("# New title\n\n## Middle\n\n" + "Body text\n\n".repeat(150) + "## Final section");
    await first.waitFor();
    await body.getByRole("button", { name: "Final section", exact: true }).click();
    await first.click();
    await editor.locator(".cm-line").filter({ hasText: "New title" }).waitFor();
    expect(await first.getAttribute("aria-current")).toBe("location");
    await rail.getByRole("button", { name: "Close", exact: true }).click();
    expect(await toggle.evaluate(node => node === document.activeElement)).toBe(true);
    await toggle.press("Enter");
    await rail.waitFor();
    await page.setViewportSize({ width: 680, height: 900 });
    const navigation = page.locator(".sidebar.is-open");
    if (await navigation.count() > 0) await navigation.getByRole("button", { name: "Close navigation", exact: true }).click();
    await toggle.click();
    await first.click();
    await first.waitFor({ state: "hidden" });
    await editor.press("ControlOrMeta+f");
    await body.locator(".workspace-document-search-bar input").waitFor();
    expect(await toggle.count()).toBe(0);
    await page.keyboard.press("Escape");
    await toggle.waitFor();
    await page.setViewportSize({ width: 1920, height: 900 });
    await rail.getByRole("button", { name: "New title", exact: true }).waitFor();
    await waitFor(() => readFile(path, "utf8"), text => text.includes("## Final section"), "the Markdown autosave");
  } finally { await browser?.close(); await fixture?.close(); }
});

const sshFixtureDirectory = process.env.JOKO_E2E_SSH_DIRECTORY;
const sshFixturePort = Number(process.env.JOKO_E2E_SSH_PORT);
const mountedSshIt = browserPath && webDirectory && sshFixtureDirectory !== undefined ? it : it.skip;

mountedIt("renders complete workspace SVGs and downloads the unchanged source while editing", { timeout: 90_000 }, () => verifyWorkspaceSvg());

mountedSshIt("reviews and retires Pi project grants through the owned OpenSSH workspace", { timeout: 120_000 }, async () => {
  if (!sshFixtureDirectory || !isAbsolute(sshFixtureDirectory) || !Number.isInteger(sshFixturePort) || sshFixturePort < 1024
    || sshFixturePort > 65535) throw new Error("Missing the isolated SSH project fixture.");
  const root = await realpath(sshFixtureDirectory);
  const parent = join(root, "reviewed"), docs = join(parent, "Project notes"), original = join(parent, "original");
  await mkdir(docs, { recursive: true });
  const workspacePath = join(root, "workspace");
  const publicKey = (await readFile(join(root, "host.pub"), "utf8")).split(" ")[1];
  if (!publicKey) throw new Error("Missing the OpenSSH server public key.");
  const fixture = await RealPiSystemFixture.start({ webDirectory, workspaceTrusted: true });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("SSH project owner");
    const { remoteHosts, credentials, store, sessionHost } = fixture.application;
    if (!remoteHosts || !credentials) throw new Error("Missing the SSH Host and credential stores.");
    const upload = { kind: "ssh_private_key" as const, connectionId: manager.connectionId };
    const { credentialUploadTicketId } = credentials.createUploadTicket(upload);
    credentials.upload(credentialUploadTicketId, await readFile(join(root, "client"), "utf8"), manager.connectionId);
    const key = await credentials.commitUpload({ ...upload, credentialUploadTicketId, displayName: "OpenSSH project fixture" });
    const hostTargetId = "workspace-real-pi";
    const host = remoteHosts.create({ targetId: hostTargetId, id: "openssh-project", hostname: "127.0.0.1",
      port: sshFixturePort, user: userInfo().username, source: "manual", credentialReferenceId: key.credentialReferenceId });
    const connected = await remoteHosts.connect(hostTargetId, host.id, host.revision);
    expect(connected).toMatchObject({ ok: true, host: { trust: { algorithm: "ssh-ed25519",
      fingerprint: sshHostKeyFingerprint(Buffer.from(publicKey, "base64")) } } });
    const createRemote = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.TARGET, id: hostTargetId },
        expectedRevision: { value: store.getTarget(hostTargetId).revision } }],
      payload: { case: "createRemoteTarget", value: { backendId: "pi", displayName: "SSH grants", hostTargetId, hostId: host.id,
        expectedHostRevision: { value: connected.host.revision }, workspacePath, requireCanonicalWorkspacePath: true } }
    }));
    expect(createRemote.state, createRemote.error?.message).toBe(OperationState.SUCCEEDED);
    if (createRemote.result?.payload.case !== "target") throw new Error("SSH project registration was not confirmed.");
    const { targetId, workspaceId, projectDirectoryReviewAvailable, sshProjectDirectoryReviewAvailable } = createRemote.result.payload.value;
    expect(projectDirectoryReviewAvailable).toBe(false);
    expect(sshProjectDirectoryReviewAvailable).toBe(true);
    const trust = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } }
    }));
    expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    const paths: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/ListProjectDirectories") || path.endsWith("/ListReviewedSshProjectDirectories")) paths.push(path.split("/").at(-1)!);
    });
    await page.goto(fixture.baseUrl);
    await pairMountedNode(page, fixture, "SSH project browser");
    await page.goto(new URL("/#/projects", fixture.baseUrl).href);
    const card = page.locator(".project-card").filter({ has: page.getByRole("heading", { name: "SSH grants", exact: true }) });
    const edit = card.getByRole("button", { name: "Edit", exact: true });
    const modal = page.getByRole("dialog"), button = (name: string) => modal.getByRole("button", { name, exact: true });
    await edit.click();
    await button("Add extra directory").click();
    await modal.getByLabel("SSH path 1").fill(parent);
    await button("Browse SSH host").click();
    await button("Project notes").click();
    await modal.locator(".project-editor__browser-location").getByText(docs, { exact: true }).waitFor();
    await button("Use this folder").click();
    expect(paths).toEqual(["ListReviewedSshProjectDirectories", "ListReviewedSshProjectDirectories"]);
    expect(await button("Save").isDisabled()).toBe(true);
    const grants = sessionHost.extraDirectories;
    expect(grants.resolveSelection(targetId, undefined)).toEqual([]);
    await modal.getByRole("checkbox", { name: "Save this directory order and the listed access levels." }).click();
    await button("Save").click();
    await modal.waitFor({ state: "hidden" });
    const approved = grants.resolveSelection(targetId, undefined);
    expect(approved).toMatchObject([{ path: docs, access: "read_write" }]);
    expect(grants.listForTarget(targetId)).toEqual([]);
    const verify = () => grants.validateSsh(store.getTarget(targetId).descriptor, approved, AbortSignal.timeout(10_000));
    await verify();
    await rename(docs, original);
    await symlink(original, docs, "dir");
    await expect(verify()).rejects.toThrow();
    const reviewed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/GetProjectDirectoryReview")
      && response.request().method() === "POST");
    await edit.click();
    const reply = await reviewed;
    expect(reply.status(), "Reopening after saving must use the current project revision").toBe(200);
    await modal.locator(".project-creation__directory").getByText(docs, { exact: true }).waitFor();
    await button("Remove").click();
    await modal.getByRole("checkbox", { name: "Remove access to all additional project directories." }).click();
    await button("Save").click();
    await modal.waitFor({ state: "hidden" });
    expect(grants.resolveSelection(targetId, undefined)).toEqual([]);
    expect(() => grants.assertCurrent(targetId, approved)).toThrow();
    expect(await realpath(docs)).toBe(original);
  } finally { await browser?.close(); await fixture.close(); }
});

mountedSshIt("browses and edits SVGs through the owned OpenSSH workspace", { timeout: 90_000 }, async () => {
  if (!sshFixtureDirectory || !isAbsolute(sshFixtureDirectory) || !Number.isInteger(sshFixturePort) || sshFixturePort < 1024 || sshFixturePort > 65535) {
    throw new Error("The OpenSSH workspace fixture requires its isolated directory and loopback port.");
  }
  const [privateKey, hostPublicKey] = await Promise.all([
    readFile(join(sshFixtureDirectory, "client"), "utf8"), readFile(join(sshFixtureDirectory, "host.pub"), "utf8")
  ]);
  const [, hostKey] = hostPublicKey.split(" ");
  if (!hostKey) throw new Error("The OpenSSH workspace fixture has no host key.");
  await verifyWorkspaceSvg({ workspaceDirectory: join(sshFixtureDirectory, "workspace"), privateKey, port: sshFixturePort,
    hostFingerprint: sshHostKeyFingerprint(Buffer.from(hostKey, "base64")) });
});

async function verifyWorkspaceSvg(ssh?: { workspaceDirectory: string; privateKey: string; port: number; hostFingerprint: string }): Promise<void> {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities,
    { key: "workspace.files", supported: true }, { key: "workspace.files.write", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    const identity = "fixture-openssh-key";
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory, ...(ssh && {
      createAuxiliaryServices: async store => ({ remoteHosts: new RemoteHostRegistry({ store, ownerId: "openssh-workspace-svg",
        connector: new Ssh2ResolvedAgentAuthConnector(), credentials: { resolve(reference) {
          if (reference !== identity) throw new Error("Unexpected SSH workspace credential.");
          return ssh.privateKey;
        } } }) })
    }) });
    let targetId = fixture.targetId(profile.id);
    const manager = await fixture.pair("SVG manager");
    const workspaceDirectory = ssh?.workspaceDirectory ?? fixture.workspaceDirectory;
    const name = "chart.svg", path = join(workspaceDirectory, name), largeName = "large.svg";
    const svg = (width: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="24"><rect width="100%" height="100%"/></svg>`;
    const original = Buffer.from(`\uFEFF${svg(40)}\r\n`);
    const large = Buffer.from(svg(40).replace("</svg>", `<!--${"x".repeat(2 * 1024 * 1024)}--></svg>`));
    await Promise.all([writeFile(path, original), writeFile(join(workspaceDirectory, largeName), large)]);
    if (ssh) {
      const registry = fixture.application.remoteHosts!;
      const host = registry.create({ targetId, id: "openssh-workspace", hostname: "127.0.0.1", port: ssh.port,
        user: userInfo().username, source: "manual", credentialReferenceId: identity });
      const connected = await registry.connect(targetId, host.id, host.revision);
      expect(connected).toMatchObject({ ok: true, host: { trust: { algorithm: "ssh-ed25519", fingerprint: ssh.hostFingerprint } } });
      const directoryScope = { targetId, hostId: host.id,
        expectedTargetRevision: { value: fixture.application.store.getTarget(targetId).revision },
        expectedHostRevision: { value: connected.host.revision } };
      const listing = await manager.clients.remoteHost.listRemoteHostDirectories({ ...directoryScope, path: "" });
      await expect(manager.clients.remoteHost.inspectRemoteHostDirectory({ ...directoryScope, path: "~" }))
        .resolves.toMatchObject({ path: listing.path, exists: true, kind: RemoteHostDirectoryKind.DIRECTORY });
      const canonicalWorkspace = await realpath(workspaceDirectory);
      const homeRelative = relative(listing.path, canonicalWorkspace);
      expect(homeRelative.length).toBeGreaterThan(0);
      expect(homeRelative === ".." || homeRelative.startsWith("../") || isAbsolute(homeRelative)).toBe(false);
      const workspaceAlias = `~/${homeRelative}`;
      await expect(manager.clients.remoteHost.listRemoteHostDirectories({ ...directoryScope, path: workspaceAlias }))
        .resolves.toMatchObject({ path: canonicalWorkspace });
      await expect(manager.clients.remoteHost.inspectRemoteHostDirectory({ ...directoryScope, path: `${workspaceAlias}/${name}` }))
        .resolves.toMatchObject({ path: join(canonicalWorkspace, name), exists: false, kind: RemoteHostDirectoryKind.FILE });
      await expect(manager.clients.remoteHost.inspectRemoteHostDirectory({ ...directoryScope, path: `${workspaceAlias}/missing` }))
        .resolves.toMatchObject({ path: join(canonicalWorkspace, "missing"), exists: false, kind: RemoteHostDirectoryKind.MISSING });
      const createProject = (workspacePath: string, createIfMissing: boolean) => submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
        preconditions: [{ entity: { kind: EntityKind.TARGET, id: targetId },
          expectedRevision: directoryScope.expectedTargetRevision }],
        payload: { case: "createRemoteTarget", value: { backendId: profile.id, displayName: "OpenSSH SVG files", hostTargetId: targetId,
          hostId: host.id, expectedHostRevision: { value: connected.host.revision }, workspacePath, createIfMissing } }
      }));
      const fileOperation = await createProject(`${workspaceAlias}/${name}`, true);
      expect(fileOperation.state).toBe(OperationState.FAILED);
      expect(fileOperation.error?.message).toContain("The SSH project path is a file.");
      expect(await readFile(join(canonicalWorkspace, name))).toEqual(original);
      const operation = await createProject(workspaceAlias, false);
      expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED);
      if (operation.result?.payload.case !== "target") throw new Error("OpenSSH project creation returned no Target.");
      const target = operation.result.payload.value;
      targetId = target.targetId;
      const trust = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId: target.workspaceId, trusted: true } }
      }));
      expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
      const visibility = join(workspaceDirectory, "visibility");
      await Promise.all([".git", "node_modules", "notes"].map(name => mkdir(join(visibility, name), { recursive: true })));
      await writeFile(join(visibility, ".gitignore"), "notes/\n");
      const directory = { workspaceId: target.workspaceId, parentRelativePath: "visibility", includeHidden: true };
      const normal = await manager.clients.workspace.listWorkspaceEntries({ ...directory, listingPolicy: WorkspaceEntryListingPolicy.DOCUMENT_TREE });
      expect(normal.entries.map(entry => entry.relativePath).sort()).toEqual(["visibility/.gitignore", "visibility/notes"]);
      const reveal = { ...directory, listingPolicy: WorkspaceEntryListingPolicy.DOCUMENT_TREE_SHOW_IGNORED };
      const first = await manager.clients.workspace.listWorkspaceEntries({ ...reveal, page: { pageSize: 2 } });
      expect(first.entries).toHaveLength(2);
      expect(first.page?.nextPageToken).toBeTruthy();
      const continuation = { ...reveal, page: { pageSize: 2, pageToken: first.page!.nextPageToken } };
      const second = await manager.clients.workspace.listWorkspaceEntries(continuation);
      expect([...first.entries, ...second.entries].map(entry => entry.relativePath).sort()).toEqual([
        "visibility/.gitignore", "visibility/node_modules", "visibility/notes"
      ]);
      expect(second.page?.nextPageToken).toBe("");
      const retired = await fixture.pair("Revocable SSH SVG reader");
      const file = { workspaceId: target.workspaceId, relativePath: name, requireBlob: true, maximumBytes: 1024n };
      const retiredPage = await retired.clients.workspace.listWorkspaceEntries({ ...reveal, page: { pageSize: 2 } });
      expect(retiredPage.page?.nextPageToken).toBeTruthy();
      const { preview } = await retired.clients.workspace.readWorkspaceFile(file);
      expect(preview).toMatchObject({ truncated: false, entry: { relativePath: name, revision: { byteSize: BigInt(original.length) } } });
      const revision = preview?.entry?.revision;
      expect(revision?.opaqueRevision).toMatch(/^sha256:[0-9a-f]{64}:/u);
      await expect(retired.clients.workspace.readWorkspaceFile({ ...file, expectedRevision: revision }))
        .resolves.toMatchObject({ preview: { entry: { revision } } });
      await expect(retired.clients.workspace.readWorkspaceFile({ ...file,
        expectedRevision: { opaqueRevision: `sha256:${"0".repeat(64)}:${original.length}` } })).rejects.toMatchObject({ code: Code.Aborted });
      fixture.application.connections.revoke(retired.connectionId);
      await expect(retired.clients.workspace.listWorkspaceEntries({ ...reveal,
        page: { pageSize: 2, pageToken: retiredPage.page!.nextPageToken } })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(retired.clients.workspace.readWorkspaceFile(file)).rejects.toMatchObject({ code: Code.Unauthenticated });
    }
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId, displayName: "SVG files"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 }, acceptDownloads: true });
    await pairFilesBrowser(page, fixture, sessionId, "SVG editor");
    const row = (file: string) => page.locator(`[data-workspace-tree-row][data-relative-path="${file}"]`);
    if (ssh) {
      const directory = row("visibility");
      const toggle = page.getByRole("button", { name: "Show ignored directories", exact: true });
      await directory.click();
      await row("visibility/notes").waitFor();
      expect(await row("visibility/node_modules").count()).toBe(0);
      await toggle.click();
      if (await directory.getAttribute("aria-expanded") === "false") await directory.click();
      await row("visibility/node_modules").waitFor();
      expect(await row("visibility/.git").count()).toBe(0);
      await toggle.click();
      if (await directory.getAttribute("aria-expanded") === "false") await directory.click();
      await row("visibility/notes").waitFor();
      await row("visibility/node_modules").waitFor({ state: "hidden" });
    }
    const body = page.locator(".workspace-files-route__document");
    const editor = body.locator(".workspace-file-editor-pane .cm-content");
    const image = body.getByRole("img", { name, exact: true });
    const imageWidth = () => image.evaluate(async element => {
      const svgImage = element as HTMLImageElement;
      await svgImage.decode();
      return svgImage.naturalWidth;
    });
    const expectDownload = async (fileName: string, expected: Buffer): Promise<void> => {
      const received = page.waitForEvent("download");
      await body.getByRole("button", { name: "Download file", exact: true }).click();
      const download = await received;
      expect(download.suggestedFilename()).toBe(fileName);
      expect((await readFile(await download.path())).equals(expected)).toBe(true);
    };
    await row(name).click();
    expect(await imageWidth()).toBe(40);
    expect(await editor.isVisible()).toBe(false);
    await body.getByRole("button", { name: "Show source", exact: true }).click();
    await editor.fill(svg(185));
    await body.locator('[data-dirty="true"]').waitFor();
    await body.getByRole("button", { name: "Show preview", exact: true }).click();
    expect(await imageWidth()).toBe(185);
    await expectDownload(name, original);
    await body.getByRole("button", { name: "Show source", exact: true }).click();
    expect(await editor.innerText()).toContain('width="185"');
    await editor.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
    await body.locator('[data-dirty="false"]').waitFor();
    const saved = await readFile(path);
    expect(saved.toString("utf8")).toContain('width="185"');
    expect(saved.length).not.toBe(original.length);
    await expectDownload(name, saved);

    await row(largeName).click();
    await body.getByText("Preview truncated", { exact: true }).waitFor();
    expect(await body.getByRole("button", { name: "Show preview", exact: true }).count()).toBe(0);
    expect(await body.getByRole("button", { name: "Show source", exact: true }).count()).toBe(0);
    expect(await body.getByRole("img", { name: largeName, exact: true }).count()).toBe(0);
    await expectDownload(largeName, large);
  } finally { await browser?.close(); await fixture?.close(); }
}

mountedIt("keeps a dirty Files editor and blocks writes when the watched file becomes binary", { timeout: 60_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities,
    { key: "workspace.files", supported: true }, { key: "workspace.files.write", supported: true },
    { key: "workspace.files.watch", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    const name = "notes.txt", path = join(fixture.workspaceDirectory, name);
    await writeFile(path, "Original file");
    const manager = await fixture.pair("Files manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Watch an edited file"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await pairFilesBrowser(page, fixture, sessionId, "Files editor");
    const row = (file: string) => page.locator(`[data-workspace-tree-row][data-relative-path="${file}"]`);
    await row(name).click();
    const body = page.locator(".workspace-files-route__document");
    const editor = body.locator(".workspace-file-editor-pane .cm-content");
    const draft = "My unsaved draft";
    await editor.fill(draft);
    await body.locator('[data-dirty="true"]').waitFor();
    const writes: WriteWorkspaceTextFileRequest[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/joko.v1.WorkspaceService/WriteWorkspaceTextFile")) {
        writes.push(fromBinary(WriteWorkspaceTextFileRequestSchema, request.postDataBuffer()!));
      }
    });
    const bytes = Buffer.from([0x00, 0x01, 0xfe, 0xff]);
    await writeFile(path, bytes);
    await body.locator('.workspace-file-body--unsupported, .workspace-file-body__truncated[role="status"]').waitFor();
    expect(await editor.allTextContents()).toEqual([draft]);
    await row("README.md").click();
    const leave = page.getByRole("dialog", { name: "Current file has unsaved changes" });
    await leave.getByRole("button", { name: "Save", exact: true }).click();
    await leave.waitFor({ state: "hidden" });
    expect(await editor.innerText()).toBe(draft);
    expect(writes).toHaveLength(0);
    expect(await readFile(path)).toEqual(bytes);

    await writeFile(path, "External text again");
    await body.getByRole("button", { name: "Overwrite latest", exact: true }).click();
    await waitFor(() => readFile(path, "utf8"), value => value === draft, "the explicitly overwritten disk text");
    await body.locator('[data-dirty="false"]').waitFor();
    expect(writes).toHaveLength(1);
    const saved = writes[0]!;
    expect(saved).toMatchObject({ relativePath: name, utf8Text: draft });
    const operation = fixture.application.store.getOperation<{ workspaceTextFileWriteJson: string }>(saved.operationId);
    expect(operation).toMatchObject({ kind: "writeWorkspaceTextFile", status: "completed" });
    const receipt = fromJsonString(WriteWorkspaceTextFileResponseSchema, operation.response!.workspaceTextFileWriteJson);
    expect(receipt).toMatchObject({ operationId: saved.operationId, entry: { relativePath: name },
      previousRevision: { opaqueRevision: saved.expectedRevision!.opaqueRevision } });
    expect(receipt.newRevision?.opaqueRevision).toBeTruthy();
  } finally {
    await browser?.close();
    await fixture?.close();
  }
});

mountedIt("restores the Files visibility preference and keeps a sent file quote out of the task draft", { timeout: 90_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "workspace.files", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    const root = fixture.workspaceDirectory;
    for (const parent of ["build", "src/bin", ".svn", ".git"]) await mkdir(join(root, parent), { recursive: true });
    const body = "This project note is inside an ignored source directory.";
    await Promise.all([
      writeFile(join(root, "build", "generated.txt"), "Generated summary"),
      writeFile(join(root, "build", "generated.txt.meta"), "Hidden metadata"),
      writeFile(join(root, "src", "bin", "note.txt"), body)
    ]);
    const manager = await fixture.pair("Files tree Owner");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Files visibility test"
    })));
    const list = (parentRelativePath: string, listingPolicy: WorkspaceEntryListingPolicy) => manager.clients.workspace.listWorkspaceEntries({
      workspaceId: "workspace-main", parentRelativePath, includeHidden: true, listingPolicy
    });
    const shown = WorkspaceEntryListingPolicy.DOCUMENT_TREE_SHOW_IGNORED;
    const current = WorkspaceEntryListingPolicy.DOCUMENT_TREE;
    expect((await list("", current)).entries.map(entry => entry.relativePath)).not.toContain("build");
    const visible = (await list("", shown)).entries.map(entry => entry.relativePath);
    expect(visible).toEqual(expect.arrayContaining(["build", "src", "README.md"]));
    expect(visible).not.toContain(".git");
    expect(visible).not.toContain(".svn");
    expect((await list("build", shown)).entries.map(entry => entry.relativePath)).toEqual(["build/generated.txt"]);
    expect((await list("src", current)).entries).toEqual([]);
    expect((await list("src", shown)).entries.map(entry => entry.relativePath)).toEqual(["src/bin"]);

    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await pairFilesBrowser(page, fixture, sessionId, "Files tree Browser");

    const toggle = page.getByRole("button", { name: "Show ignored directories", exact: true });
    const row = (path: string) => page.locator(`[data-workspace-tree-row][data-relative-path="${path}"]`);
    await row("README.md").waitFor({ state: "visible" });
    expect(await toggle.getAttribute("aria-pressed")).toBe("false");
    expect(await row("build").count()).toBe(0);
    await toggle.click();
    await row("build").waitFor({ state: "visible" });
    expect(await toggle.getAttribute("aria-pressed")).toBe("true");
    await row("src").click();
    await row("src/bin").click();
    await row("src/bin/note.txt").click();
    const document = page.locator(".workspace-files-route__document");
    await document.getByText(body, { exact: true }).waitFor({ state: "visible" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl })
      .getByRole("button", { name: "Connect", exact: true }).click();
    await row("build").waitFor({ state: "visible" });
    expect(await toggle.getAttribute("aria-pressed")).toBe("true");
    await document.getByText(body, { exact: true }).waitFor({ state: "visible" });

    await toggle.click();
    await row("build").waitFor({ state: "hidden" });
    await row("README.md").waitFor({ state: "visible" });
    expect(await row("src/bin").count()).toBe(0);
    expect(await toggle.getAttribute("aria-pressed")).toBe("false");
    expect(await document.getByText(body, { exact: true }).isVisible()).toBe(true);

    const editor = document.locator(".cm-content");
    const line = editor.locator(".cm-line").filter({ hasText: body });
    await line.scrollIntoViewIfNeeded();
    const selection = await line.evaluate(element => {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      const [first, ...rest] = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
      if (first === undefined) throw new Error("The workspace file has no rendered text range.");
      const last = rest.at(-1) ?? first;
      return { left: first.left + 0.5, top: first.top + first.height / 2, right: last.right - 0.5, bottom: last.top + last.height / 2 };
    });
    await page.mouse.move(selection.left, selection.top);
    await page.mouse.down();
    await page.mouse.move(selection.right, selection.bottom, { steps: 12 });
    await page.mouse.up();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(body);
    await page.locator(".selection-quote-actions").getByRole("button", { name: "Add to chat", exact: true }).click();
    const filesPane = page.locator(".session-pane--files-rail");
    const quote = filesPane.locator(".composer-rich-editor__content [data-selection-quote-chip]")
      .and(filesPane.getByLabel(`note.txt:L1: ${body}`, { exact: true }));
    await quote.waitFor({ state: "visible" });
    const store = fixture.application.store;
    await filesPane.locator(".send-button").click();
    const accepted = await waitFor(async () => store.listQueueItems({ sessionId })[0], value => value !== undefined, "the original file quote");
    if (accepted === undefined) throw new Error("The file quote did not reach the task queue.");
    expect(accepted.body.quotesEncoded).toBe(true);
    expect(accepted.body.text).toContain("src/bin/note.txt");
    expect(accepted.body.text).toContain(body);
    await waitFor(() => manager.clients.run.getRun({ runId: accepted.runId }), value => value.run?.state === RunState.SUCCEEDED,
      "the task's original file quote to settle");

    await page.locator(".workspace-files-sidebar__back-slot button").click();
    const task = page.locator(`.session-pane:not(.session-pane--files-rail)[data-input-session-id="${sessionId}"]`);
    const draft = task.locator(".composer-rich-editor__content");
    await draft.focus();
    await draft.press("ControlOrMeta+End");
    const freshPrompt = "New task input after leaving Files";
    await page.keyboard.insertText(freshPrompt);
    expect(await draft.locator("[data-selection-quote-chip]").count()).toBe(0);
    await task.locator(".send-button").click();
    const next = await waitFor(async () => store.listQueueItems({ sessionId }).find(item => item.runId !== accepted.runId),
      value => value !== undefined, "the new input from the same task");
    expect(next?.body.text).toBe(freshPrompt);
    expect(next?.body.quotesEncoded).not.toBe(true);
  } finally {
    await browser?.close();
    await fixture?.close();
  }
});

mountedIt("sends a Files directory containing spaces as the original typed workspace reference", { timeout: 90_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [
    ...PI_LIKE_PROFILE.capabilities.filter(capability => capability.key !== "input.mention"),
    { key: "input.mention", supported: true, options: ["workspace_directory"] },
    { key: "workspace.files", supported: true }
  ] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    await mkdir(join(fixture.workspaceDirectory, "design docs"));
    const manager = await fixture.pair("Directory drop Owner");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Directory drop test"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await pairFilesBrowser(page, fixture, sessionId, "Directory drop Browser");

    const directory = page.locator('[data-workspace-tree-row][data-relative-path="design docs"]');
    const pane = page.locator(".session-pane--files-rail");
    const draft = pane.locator(".composer-rich-editor__content");
    await directory.dragTo(draft);
    const chip = draft.locator('[data-composer-mention="true"]');
    await chip.waitFor();
    const token = '@"design docs/"';
    expect(await chip.getAttribute("data-serialized")).toBe(token);
    const store = fixture.application.store;
    const adapter = fixture.adapter(profile.id);
    await pane.locator(".send-button").click();
    const queued = await waitFor(async () => store.listQueueItems({ sessionId })[0], value => value !== undefined, "the typed directory input");
    expect(queued?.body).toMatchObject({
      text: token,
      mentions: [{ kind: "workspace_directory", label: "design docs", reference: "design docs", workspaceId: "workspace-main" }],
      mentionRanges: [{ start: 0, end: token.length, mentionIndex: 0 }]
    });
    expect(queued).toBeDefined();
    await waitFor(() => manager.clients.run.getRun({ runId: queued!.runId }), value => value.run?.state === RunState.SUCCEEDED, "the typed directory input to settle");
    expect(adapter.sendCalls[0]?.mentions).toMatchObject([{ kind: "workspace_directory", reference: "design docs", workspaceId: "workspace-main" }]);
  } finally {
    await browser?.close();
    await fixture?.close();
  }
});

mountedIt("pastes an absolute local directory into Codex as a typed input and sends its native path", { timeout: 90_000 }, async () => {
  const backendId = "codex-directory-paste";
  const native = new FakeCodexAppServer();
  const host = new AppServerHost({ transportFactory: () => native.createTransport() });
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ webDirectory, distinctBackendWorkspaceIds: true, backendFactories: [{ instanceId: backendId, adapterKind: "codex",
      displayName: "Local Codex directory fixture", create: ({ generation }) => createCodexAdapter({ id: backendId, instanceGeneration: generation, host }) }] });
    const path = join(fixture.workspaceDirectory, "design docs");
    await mkdir(path);
    const manager = await fixture.pair("Codex directory Owner");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId, targetId: fixture.targetId(backendId), displayName: "Codex directory paste"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: fixture.baseUrl });
    await pairFilesBrowser(page, fixture, sessionId, "Codex directory Browser", "tasks");
    const pane = page.locator(`.session-pane[data-input-session-id="${sessionId}"]`);
    const draft = pane.locator(".composer-rich-editor__content");
    await draft.waitFor({ state: "visible" });
    await page.evaluate(value => navigator.clipboard.writeText(value), path);
    await draft.press("ControlOrMeta+V");
    const token = '@"design docs/"';
    const chip = draft.locator('[data-composer-mention="true"]');
    await waitFor(() => chip.getAttribute("data-serialized"), value => value === token, "the typed directory from the clipboard");
    const message = " Summarize the selected directory.";
    await draft.press("End");
    await page.keyboard.insertText(message);
    await pane.locator(".send-button").click();
    const store = fixture.application.store;
    const queued = await waitFor(async () => store.listQueueItems({ sessionId })[0], item => item?.state === "backend_accepted", "the Codex directory dispatch");
    expect(queued?.body).toMatchObject({ text: token + message,
      mentions: [{ kind: "workspace_directory", reference: "design docs", workspaceId: fixture.targetId(backendId) }],
      mentionRanges: [{ start: 0, end: token.length, mentionIndex: 0 }] });
    expect(native.transport!.requests.filter(request => request.method === "turn/start")).toMatchObject([{ params: { input: [
      { type: "text", text: `${token}${message}\n\nWorkspace directory reference: ${JSON.stringify({ name: "design docs", path })}` }
    ] } }]);
    await native.completeTurn(store.getSession(sessionId).descriptor.binding.nativeSessionId!);
  } finally { await browser?.close(); await fixture?.close(); await host.shutdown(); }
});

mountedIt("drags a Files directory into published Pi and submits its original typed native path", { timeout: 90_000 }, async () => {
  let fixture: RealPiSystemFixture | undefined;
  let browser: Browser | undefined;
  try {
    const system = fixture = await RealPiSystemFixture.start({ webDirectory });
    const targetId = "workspace-real-pi";
    await mkdir(join(system.workspaceDirectory, "design docs"));
    const manager = await system.pair("Pi directory Owner");
    expect((await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } }
    }))).state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName: "Pi directory drop"
    })));
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await pairFilesBrowser(page, system, sessionId, "Pi directory Browser");
    const directory = page.locator('[data-workspace-tree-row][data-relative-path="design docs"]');
    const pane = page.locator(".session-pane--files-rail");
    const draft = pane.locator(".composer-rich-editor__content");
    await directory.dragTo(draft);
    const token = '@"design docs/"';
    const chip = draft.locator('[data-composer-mention="true"]');
    expect(await chip.getAttribute("data-serialized")).toBe(token);
    await pane.locator(".send-button").click();
    const queued = await waitFor(async () => system.application.store.listQueueItems({ sessionId })[0], value => value !== undefined, "the Pi directory input");
    expect(queued?.body).toMatchObject({ text: token, mentions: [{ kind: "workspace_directory", reference: "design docs", workspaceId: targetId }],
      mentionRanges: [{ start: 0, end: token.length, mentionIndex: 0 }] });
    await waitFor(() => manager.clients.run.getRun({ runId: queued!.runId }), value => value.run?.state === RunState.SUCCEEDED, "the Pi directory Run", 45_000);
    expect(system.providerRequests).toHaveLength(1);
    const messages = system.providerRequests[0]?.body["messages"] as { role: string; content: string | { text: string }[] }[];
    const message = messages.find(item => item.role === "user")?.content;
    const nativeText = Array.isArray(message) ? message.map(part => part.text).join("\n") : message;
    expect(nativeText).toContain(token);
    expect(nativeText).toContain(`- workspace_directory: ${JSON.stringify({ name: "design docs", path: join(system.workspaceDirectory, "design docs") })}`);
  } finally { await browser?.close(); await fixture?.close(); }
});

async function pairFilesBrowser(page: Page, fixture: Pick<OrchestratorE2eFixture, "anonymous" | "baseUrl" | "pairingCode">,
  sessionId: string, device: string, route: "files" | "tasks" = "files"): Promise<void> {
  const url = `${fixture.baseUrl}/#/${route}/${encodeURIComponent(sessionId)}`;
  const bootErrors: string[] = [];
  page.on("pageerror", error => bootErrors.push(error.message));
  page.on("requestfailed", request => {
    if (request.resourceType() === "script") bootErrors.push(`${new URL(request.url()).pathname} ${request.failure()?.errorText}`);
  });
  const response = await page.goto(url, { waitUntil: "domcontentloaded" });
  expect(response?.status(), "mounted Web document").toBe(200);
  try {
    await page.locator(".connection-card").waitFor({ state: "visible" });
  } catch (cause) {
    const rootChildren = await page.locator("#root").locator(":scope > *").count();
    throw new Error(`Files pairing screen failed to mount (root children: ${rootChildren}, startup errors: ${JSON.stringify(bootErrors)}).`, { cause });
  }
  await pairMountedNode(page, fixture, device);
}
