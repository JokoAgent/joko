import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { RunState } from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import {
  CredentialManager,
  CredentialVault,
  MessageSearchEmbeddingCoordinator,
  ProviderCatalogManager
} from "@joko/orchestrator";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { _electron, type ElectronApplication } from "playwright-core";
import { afterEach, expect, it } from "vitest";

import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, waitFor } from "./fixture.js";
import { chooseSearchFilter, openSearchFilter } from "./conversation-search-filter.js";
import { createPackagedDesktopStartupEvidence, readLaunchedWindowsDesktopProcess, type OwnedWindowsDesktopProcess } from "./packaged-desktop-startup.js";
import {
  archiveMutation,
  createSessionMutation,
  queueRunIdFrom,
  sendInputMutation,
  sessionIdFrom,
  submit
} from "./operations.js";

const packagedIt = process.platform === "win32" && process.env.JOKO_PACKAGED_DESKTOP_EXECUTABLE?.trim()
  ? it : it.skip;
const SECONDARY_BACKEND_ID = "search-secondary";
const EMBEDDING_MODEL_ID = "voyage/voyage-4";

class SearchFixtureAdapter extends InstrumentedFakeAdapter {
  override async describe(): Promise<BackendDescriptor> {
    const descriptor = await super.describe();
    return {
      ...descriptor,
      providers: PI_LIKE_PROFILE.models.map((model) => ({
        providerId: model.providerId,
        displayName: model.providerId,
        api: model.api,
        authenticationState: "not_required",
        loginMethods: [],
        supportsLogin: false,
        supportsLogout: false,
        supportsRefresh: false,
        supportsModelRefresh: false
      }))
    };
  }
}

let fixture: OrchestratorE2eFixture | undefined;
let secondFixture: OrchestratorE2eFixture | undefined;
let embeddingServer: Server | undefined;
let desktop: ElectronApplication | undefined;
let desktopIdentity: OwnedWindowsDesktopProcess | undefined;
let profileDirectory: string | undefined;
const startupEvidence = createPackagedDesktopStartupEvidence();

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") {
    console.error("Packaged search: startup state.", JSON.stringify(await startupEvidence.snapshot(desktop)));
  }
  startupEvidence.reset();
  try {
    await closeDesktop(task.result?.state === "fail");
  } finally {
    await Promise.all([fixture?.close(), secondFixture?.close()]);
    fixture = undefined;
    secondFixture = undefined;
    if (embeddingServer !== undefined) {
      embeddingServer.closeAllConnections();
      await new Promise<void>((resolveClose, rejectClose) => embeddingServer!.close((error) =>
        error ? rejectClose(error) : resolveClose()));
      embeddingServer = undefined;
    }
    if (profileDirectory !== undefined && desktop === undefined) {
      const target = resolve(profileDirectory);
      if (dirname(target) !== resolve(tmpdir()) || !target.split(/[\\/]/u).at(-1)?.startsWith("joko-search-desktop-")) {
        throw new Error("Refusing to remove an unexpected search Desktop profile.");
      }
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      profileDirectory = undefined;
    }
  }
}, 90_000);

async function launchSearchDesktop() {
  const executablePath = resolve(process.env.JOKO_PACKAGED_DESKTOP_EXECUTABLE!);
  profileDirectory = await mkdtemp(join(tmpdir(), "joko-search-desktop-"));
  desktop = await _electron.launch({
    executablePath,
    env: {
      ...process.env,
      JOKO_DESKTOP_MANAGED_ORCHESTRATOR: "0",
      JOKO_DESKTOP_PACKAGED_SMOKE: "1",
      JOKO_DESKTOP_SMOKE_SCOPE: "external",
      ...startupEvidence.environment(profileDirectory),
      JOKO_DESKTOP_SMOKE_USER_DATA: profileDirectory
    },
    timeout: 60_000
  });
  console.info("Packaged search: Desktop launch returned.");
  const launcherPid = desktop.process().pid;
  if (launcherPid === undefined) throw new Error("Search Desktop returned no spawned process ID.");
  const identity = await readLaunchedWindowsDesktopProcess(launcherPid, executablePath);
  if (resolve(identity.executablePath).toLowerCase() !== executablePath.toLowerCase()) {
    throw new Error("Search Desktop launched an unexpected executable.");
  }
  desktopIdentity = identity;
  console.info("Packaged search: owned process confirmed.");
  const page = await desktop.firstWindow({ timeout: 60_000 });
  console.info("Packaged search: first window ready.");
  let profileDeadline: ReturnType<typeof setTimeout> | undefined;
  const profile = await Promise.race([
    desktop.evaluate(({ app }) => ({ pid: process.pid, path: app.getPath("userData") })),
    new Promise<never>((_resolve, reject) => {
      profileDeadline = setTimeout(() => reject(new Error("Search Desktop did not report its Main process and profile.")), 15_000);
    })
  ]).finally(() => clearTimeout(profileDeadline));
  const profileRelative = relative(profileDirectory, profile.path);
  expect(profile.pid).toBe(identity.pid);
  if (profileRelative.startsWith("..") || isAbsolute(profileRelative)) {
    throw new Error("Search Desktop did not use its isolated profile.");
  }
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(30_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.locator(".connection-screen").waitFor({ state: "visible", timeout: 30_000 });
  console.info("Packaged search: connection page visible.");
  return { page, pageErrors };
}

packagedIt("searches completed and paged older messages through packaged Desktop without stale results", {
  timeout: 300_000
}, async () => {
  const embeddingQueries: string[] = [];
  embeddingServer = createServer(async (request, response) => {
    try {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/v1/embeddings");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        readonly model: string;
        readonly input: readonly string[];
        readonly input_type: string;
        readonly dimensions: number;
      };
      expect(body.model).toBe(EMBEDDING_MODEL_ID);
      expect(body.dimensions).toBe(1024);
      if (body.input_type === "query") embeddingQueries.push(...body.input);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        object: "list",
        model: EMBEDDING_MODEL_ID,
        data: body.input.map((_text, index) => ({
          object: "embedding",
          index,
          embedding: Array.from({ length: 1024 }, (_, axis) => axis === 0 ? 1 : 0)
        }))
      }));
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise<void>((resolveListen) => embeddingServer!.listen(0, "127.0.0.1", resolveListen));
  const address = embeddingServer.address();
  if (address === null || typeof address === "string") throw new Error("Embedding server has no TCP address.");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  let providers!: ProviderCatalogManager;
  let searchIndex!: MessageSearchEmbeddingCoordinator;
  fixture = await OrchestratorE2eFixture.start({
    profiles: [PI_LIKE_PROFILE, {
      ...PI_LIKE_PROFILE, id: SECONDARY_BACKEND_ID, displayName: "Secondary search Backend"
    }],
    createAdapter: (profile) => new SearchFixtureAdapter(profile),
    createAuxiliaryServices: async (store, dataDirectory) => {
      const vault = await CredentialVault.open(join(dataDirectory, "search-vault.key"));
      const credentials = new CredentialManager({ vault, storagePath: join(dataDirectory, "search-credentials.json") });
      await credentials.initialize();
      providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: PI_LIKE_PROFILE.id });
      providers.initialize();
      await providers.upsert({
        backendId: PI_LIKE_PROFILE.id,
        credentialOrigin: "",
        provider: {
          id: "search-local", baseUrl, api: "openai-completions", keyless: true,
          models: [{ id: EMBEDDING_MODEL_ID, name: "Local embedding", contextWindow: 32_768, maxTokens: 4_096 }]
        },
        displayName: "Local search", kind: "custom_endpoint", credentialBindings: {},
        enabled: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false
      });
      searchIndex = new MessageSearchEmbeddingCoordinator({ store, providers });
      searchIndex.start();
      return { providers, messageSearch: searchIndex };
    }
  });
  const manager = await fixture.pair("Search Desktop manager");
  const createSearchSession = async (backendId: string, displayName: string, turns: readonly string[]) => {
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId, targetId: fixture!.targetId(backendId), displayName })));
    for (const text of turns) {
      const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
      const sent = await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, generation, text));
      await waitFor(() => manager.clients.run.getRun({ runId: queueRunIdFrom(sent) }),
        (run) => run.run?.state === RunState.SUCCEEDED, `completed search turn ${text}`);
    }
    return sessionId;
  };
  const alphaSessionId = await createSearchSession(PI_LIKE_PROFILE.id, "Alpha task", [
    "mosaicneedle alpha one", "mosaicneedle alpha two", "mosaicneedle alpha three", "mosaicneedle alpha four"
  ]);
  const betaSessionId = await createSearchSession(SECONDARY_BACKEND_ID, "Beta task", ["mosaicneedle beta one"]);
  await waitFor(async () => { await searchIndex.drain(); return searchIndex.status(); },
    (status) => status.doneCount === 5 && status.pendingCount === 0, "indexed Desktop search turns");
  expect(searchIndex.status().vectorAvailable).toBe(true);
  console.info("Packaged search fixture and index are ready.");

  const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Search Desktop" }, { timeoutMs: 30_000 });
  if (challenge.challenge === undefined) throw new Error("Desktop pairing returned no challenge.");
  console.info("Packaged search: pairing challenge ready.");
  const { page, pageErrors } = await launchSearchDesktop();
  await page.locator(".connection-tabs > button").nth(2).click();
  await page.locator('details.device-authorization__manual > summary').click();
  await page.getByLabel("Joko node address").fill(fixture.baseUrl);
  await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
  await page.getByLabel("Device name").fill("Search Desktop");
  await page.locator("form.pair-form button[type=submit]").click();
  await page.locator(".app").waitFor({ state: "visible", timeout: 30_000 });
  console.info("Packaged search Desktop is paired.");

  const searchInput = page.locator("#conversation-search-input");
  await searchInput.fill("mosaicneedle");
  const alphaResult = page.locator('.conversation-search-result[aria-label="Alpha task"]');
  const betaResult = page.locator('.conversation-search-result[aria-label="Beta task"]');
  await alphaResult.waitFor({ state: "visible", timeout: 30_000 });
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  expect(await alphaResult.locator(".conversation-search-result__hit").count()).toBe(3);
  await alphaResult.locator(".conversation-search-result__more").click();
  expect(await alphaResult.locator(".conversation-search-result__hit").count()).toBeGreaterThan(3);
  await waitFor(() => Promise.resolve(embeddingQueries.length), (count) => count > 0,
    "packaged Desktop hybrid embedding query", 10_000);
  expect(embeddingQueries).toContain("mosaicneedle");

  await page.locator(".conversation-search-filter > summary").click();
  const filter = page.locator(".conversation-search-filter");
  await chooseSearchFilter(page, "Agent", "Secondary search Backend");
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await alphaResult.waitFor({ state: "hidden", timeout: 30_000 });
  await chooseSearchFilter(page, "Agent", "All agents");
  await chooseSearchFilter(page, "Status", "Archived");
  await betaResult.waitFor({ state: "hidden", timeout: 30_000 });
  await submit(manager.clients.operation, manager.connectionId, archiveMutation(betaSessionId, true));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Connect", exact: true }).click({ timeout: 30_000 });
  await page.locator('.app').waitFor({ state: 'visible', timeout: 30_000 });
  await page.locator(`.sidebar [data-session-id="${alphaSessionId}"]`).first()
    .waitFor({ state: 'visible', timeout: 30_000 });
  await searchInput.fill("mosaicneedle");
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await chooseSearchFilter(page, "Status", "All");
  await openSearchFilter(page);
  const betaProjectName = fixture.application.store.getTarget(fixture.targetId(SECONDARY_BACKEND_ID)).descriptor.displayName;
  await filter.locator(".conversation-search-filter__projects label").filter({ has: page.getByText(betaProjectName, { exact: true }) }).click();
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await alphaResult.waitFor({ state: "hidden", timeout: 30_000 });
  await filter.locator(".conversation-search-filter__header button").click();
  await chooseSearchFilter(page, "Sort by", "Oldest activity");
  await searchInput.fill("+ mosaicneedle unmatched");
  await page.locator(".conversation-search-result").first().waitFor({ state: "hidden", timeout: 30_000 });
  await searchInput.fill("mosaicneedle");
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await providers.deleteRuntime(PI_LIKE_PROFILE.id, "search-local", {
    expectedVersion: providers.get(PI_LIKE_PROFILE.id, "search-local").version
  });
  searchIndex.reconcileAvailability();
  expect(searchIndex.status().enabled).toBe(false);
  await page.setViewportSize({ width: 1440, height: 960 });
  await searchInput.fill("mosaicneedle alpha");
  await alphaResult.waitFor({ state: "visible", timeout: 30_000 });
  const queryCountAfterLoss = embeddingQueries.length;
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1_100));
  expect(embeddingQueries).toHaveLength(queryCountAfterLoss);
  expect(await page.locator(".sidebar-search__status--error").count()).toBe(0);
  console.info("Packaged search lexical fallback is verified.");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Connect", exact: true }).click({ timeout: 30_000 });
  await page.locator('.app').waitFor({ state: 'visible', timeout: 30_000 });
  await page.locator(`.sidebar [data-session-id="${alphaSessionId}"]`).first()
    .waitFor({ state: 'visible', timeout: 30_000 });
  await searchInput.fill("mosaicneedle alpha");
  await alphaResult.waitFor({ state: "visible", timeout: 30_000 });
  await searchInput.fill("mosaicneedle");
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByRole("button", { name: "Close Context tab", exact: true }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Open details", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
  expect(await page.locator(".inspector-dock-group[data-edge]").count()).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await betaResult.locator(".conversation-search-result__hit").first().press("Enter");
  await page.locator(`.timeline[data-timeline-session-id="${betaSessionId}"]`)
    .waitFor({ state: "visible", timeout: 30_000 });
  const focused = page.locator(".timeline__row.is-search-focus");
  await focused.waitFor({ state: "visible", timeout: 30_000 });
  expect(await focused.evaluate((row) => row.ownerDocument.activeElement === row)).toBe(true);
  expect(await focused.innerText()).toContain("mosaicneedle beta one");
  expect(await page.evaluate(() => window.location.hash)).toContain(encodeURIComponent(betaSessionId));

  const earlyPage = await manager.clients.session.listSessionTimeline({ sessionId: alphaSessionId, limit: 240 });
  const earlyEventIds = new Set(earlyPage.events.map((event) => event.eventId));
  // Fill through the actual paging boundary rather than running extra turns
  // after every original event has already left the newest page.
  let latestPage = earlyPage;
  for (let turn = 0; turn < 230 && (latestPage.nextBeforeCursor === undefined
    || latestPage.events.some((event) => earlyEventIds.has(event.eventId))); turn += 1) {
    const generation = BigInt(fixture.application.store.getSession(alphaSessionId).descriptor.binding.generation);
    const sent = await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(alphaSessionId, generation, `timeline filler ${turn}`));
    await waitFor(() => manager.clients.run.getRun({ runId: queueRunIdFrom(sent) }),
      (run) => run.run?.state === RunState.SUCCEEDED, `completed Timeline filler ${turn}`);
    latestPage = await manager.clients.session.listSessionTimeline({ sessionId: alphaSessionId, limit: 240 });
  }
  expect(latestPage.nextBeforeCursor).toBeDefined();
  expect(latestPage.events.some((event) => earlyEventIds.has(event.eventId))).toBe(false);
  console.info("Packaged search reached the older-page boundary.");

  await page.getByRole("button", { name: "Open navigation" }).click();
  await searchInput.waitFor({ state: "visible", timeout: 10_000 });
  await page.setViewportSize({ width: 1440, height: 960 });
  await searchInput.fill("mosaicneedle alpha one");
  const oldAlphaHit = alphaResult.locator(".conversation-search-result__hit")
    .filter({ hasText: "mosaicneedle alpha one" }).first();
  await oldAlphaHit.click({ timeout: 30_000 });
  await page.locator(`.timeline[data-timeline-session-id="${alphaSessionId}"]`)
    .waitFor({ state: "visible", timeout: 30_000 });
  const oldAlphaFocus = focused.filter({ hasText: "mosaicneedle alpha one" });
  await oldAlphaFocus.waitFor({ state: "visible", timeout: 30_000 });
  await searchInput.fill("mosaicneedle alpha one");
  await alphaResult.locator(".conversation-search-result__session").click();
  await page.waitForFunction(id => {
    const root = document.querySelector<HTMLElement>(`.timeline[data-timeline-session-id="${CSS.escape(id)}"]`);
    return root && root.scrollHeight - root.clientHeight - root.scrollTop < 8 && !root.querySelector(".is-search-focus");
  }, alphaSessionId, { timeout: 30_000 });
  await searchInput.fill("mosaicneedle beta one");
  await betaResult.waitFor({ state: "visible", timeout: 30_000 });
  await betaResult.locator(".conversation-search-result__hit").first().click();
  await page.locator(`.timeline[data-timeline-session-id="${betaSessionId}"]`)
    .waitFor({ state: "visible", timeout: 30_000 });
  await focused.filter({ hasText: "mosaicneedle beta one" })
    .waitFor({ state: "visible", timeout: 30_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await Promise.race([
    page.locator(".app").waitFor({ state: "visible", timeout: 30_000 }),
    page.locator(".connection-screen").waitFor({ state: "visible", timeout: 30_000 })
  ]);
  if (await page.locator(".connection-screen").isVisible()) {
    await page.getByRole("button", { name: "Connect", exact: true }).click({ timeout: 30_000 });
  }
  await page.locator(".app").waitFor({ state: "visible", timeout: 30_000 });
  await page.locator(`.sidebar [data-session-id="${alphaSessionId}"]`).first()
    .waitFor({ state: "visible", timeout: 30_000 });
  await searchInput.fill("mosaicneedle alpha one");
  await oldAlphaHit.click({ timeout: 30_000 });
  await page.locator(`.timeline[data-timeline-session-id="${alphaSessionId}"]`)
    .waitFor({ state: "visible", timeout: 30_000 });
  await oldAlphaFocus.waitFor({ state: "visible", timeout: 30_000 });
  expect(await oldAlphaFocus.innerText()).not.toContain("mosaicneedle beta one");
  expect(pageErrors).toEqual([]);
  console.info("Packaged search is ready for normal Desktop exit.");
  await closeDesktop();
});

packagedIt("filters task sources across two paired nodes and reopens the original remote hit in packaged Desktop", {
  timeout: 180_000
}, async () => {
  const west = fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE], serverId: "search-west" });
  const east = secondFixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE], serverId: "search-east" });
  const addTasks = async (node: OrchestratorE2eFixture, name: string) => {
    const owner = await node.pair(name + " owner");
    const { store } = node.application;
    const addTask = async (kind: string, installation = "") => {
      const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
        createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: node.targetId(), displayName: name + " " + kind })));
      // Seed the durable origin receipt, not a catalog entry or a renderer cache.
      if (installation) store.setSetting("service", "extension-task-owners", sessionId, {
        version: 1, sessionId, extensionId: "reports", installation
      });
      const session = store.getSession(sessionId).descriptor;
      for (const ordinal of ["one", "two", "three", "four"]) {
        store.appendEvent({ id: `source-${sessionId}-${ordinal}`, backendId: session.backendId, targetId: session.targetId,
          sessionId, generation: session.binding.generation, traceId: sessionId,
          payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "sourcewitness " + ordinal }] } });
      }
      const detail = await owner.clients.session.getSession({ sessionId });
      expect(detail.session?.taskSource).toMatchObject({ extensionId: installation ? "reports" : "", installationId: installation });
      return sessionId;
    };
    await addTask("ordinary");
    const second = await addTask("second", name.toLowerCase() + "-two-installation");
    const first = await addTask("first", name.toLowerCase() + "-one-installation");
    return { first, second };
  };
  const { first: westFirst } = await addTasks(west, "West");
  const { second: eastSecond } = await addTasks(east, "East");

  const { page, pageErrors } = await launchSearchDesktop();
  await page.setViewportSize({ width: 1440, height: 960 });
  await pairMountedNode(page, west, "West Desktop");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await pairMountedNode(page, east, "East Desktop");
  const switcher = page.locator(".machine-switcher");
  await switcher.locator("summary").click();
  await switcher.locator(".machine-switcher__profile-main").filter({ hasText: east.baseUrl }).locator("em").waitFor();
  await switcher.locator(".machine-switcher__all").click();
  await switcher.locator('.machine-switcher__all[aria-checked="true"]').waitFor();
  await switcher.locator(".machine-switcher__profile-main").filter({ hasText: west.baseUrl })
    .getByRole("img", { name: "Online", exact: true }).waitFor();
  await switcher.locator("summary").click();

  const results = page.locator(".conversation-search-result");
  const expectTasks = async (...titles: string[]) => {
    await expect.poll(async () => (await results.locator(".conversation-search-result__title").allTextContents()).sort(),
      { timeout: 30_000 }).toEqual(titles.sort());
    expect(await page.locator(".sidebar-search__status--error").count()).toBe(0);
  };
  // The installation choice appears only once the selected peer has a live
  // authenticated snapshot, not merely a saved name or cached search title.
  const listSettings = page.locator(".sidebar-list-settings > button[aria-haspopup=menu]");
  await listSettings.click();
  await page.locator(".sidebar-list-settings__menu").getByRole("menuitem", { name: /^Filters\b/ }).click();
  await page.getByRole("menuitem", { name: /^Task source\b/ }).click();
  const sourceMenu = page.getByRole("menu", { name: "Task source", exact: true });
  for (const suffix of ["east-one", "east-two", "west-one"]) {
    const option = sourceMenu.getByRole("menuitemcheckbox", { name: new RegExp(suffix + "$") });
    await option.click();
    await expect.poll(() => option.getAttribute("aria-checked")).toBe("true");
  }
  await listSettings.click();
  await page.locator("#conversation-search-input").fill("sourcewitness");
  await expectTasks("West first", "East first", "East second");
  await chooseSearchFilter(page, "Task source", /^reports · .+ · west-two$/u);
  await expectTasks("West second");
  await chooseSearchFilter(page, "Task source", "All sources");
  await expectTasks("West ordinary", "West first", "West second", "East ordinary", "East first", "East second");
  await chooseSearchFilter(page, "Task source", "Ordinary tasks");
  await expectTasks("West ordinary", "East ordinary");
  await chooseSearchFilter(page, "Task source", "All plugin tasks");
  await expectTasks("West first", "West second", "East first", "East second");
  await chooseSearchFilter(page, "Task source", /^reports · .+ · east-two$/u);
  await expectTasks("East second");
  const input = page.locator("#conversation-search-input");
  await input.fill('"sourcewitness two"');
  await expect.poll(() => results.locator(".conversation-search-result__hit strong").allTextContents(), { timeout: 30_000 })
    .toEqual(["sourcewitness two"]);
  await expectTasks("East second");
  const filterSummary = page.locator(".conversation-search-filter[open] > summary");
  if (await filterSummary.isVisible()) await filterSummary.click();
  await results.locator(".conversation-search-result__hit").click();
  const localFocus = page.locator(`.timeline[data-timeline-session-id="${eastSecond}"] .timeline__row.is-search-focus`);
  await localFocus.waitFor({ state: "visible" });
  expect(await localFocus.innerText()).toContain("sourcewitness two");
  expect(new URLSearchParams((await page.evaluate(() => location.hash)).split("?")[1]).get("event")).toBe(`source-${eastSecond}-two`);
  await input.fill("sourcewitness");
  await chooseSearchFilter(page, "Task source", /^reports · .+ · west-one$/u);
  await expectTasks("West first");
  const openFilter = page.locator(".conversation-search-filter[open] > summary");
  if (await openFilter.isVisible()) await openFilter.click();

  const remote = page.locator(".conversation-search-result--remote");
  const hits = remote.locator(".conversation-search-result__hit");
  expect(await hits.count()).toBe(3);
  await remote.locator(".conversation-search-result__more").click();
  expect(await hits.count()).toBe(4);
  const hiddenHit = hits.nth(3);
  const snippet = await hiddenHit.locator("strong").innerText();
  expect(snippet).toMatch(/^sourcewitness (one|two|three|four)$/u);
  await hiddenHit.press("Enter");
  const focused = page.locator(`.timeline[data-timeline-session-id="${westFirst}"] .timeline__row.is-search-focus`);
  await focused.waitFor({ state: "visible" });
  expect(await focused.evaluate(row => row.ownerDocument.activeElement === row)).toBe(true);
  expect(await focused.innerText()).toContain(snippet);
  const [path, params] = (await page.evaluate(() => location.hash)).split("?");
  expect(path).toBe("#/tasks/" + encodeURIComponent(westFirst));
  expect(new URLSearchParams(params).get("event")).toBe(`source-${westFirst}-${snippet.split(" ")[1]}`);
  await switcher.locator("summary").click();
  await switcher.locator(".machine-switcher__profile-main").filter({ hasText: west.baseUrl }).locator("em").waitFor();
  expect(pageErrors).toEqual([]);
  await closeDesktop();
});

async function closeDesktop(afterFailure = false): Promise<void> {
  if (desktopIdentity === undefined) return;
  const original = desktopIdentity;
  const current = await readOwnedDesktopProcess(original.pid);
  if (current !== undefined && (current.executablePath.toLowerCase() !== original.executablePath.toLowerCase()
    || current.startedAt !== original.startedAt)) {
    throw new Error("Search Desktop cleanup refused a changed process identity.");
  }
  if (current !== undefined) {
    if (afterFailure) await stopDesktopProcess(original.pid);
    else void desktop?.evaluate(({ app }) => { setTimeout(() => app.quit(), 50); return true; }).catch(() => undefined);
    try {
      await waitFor(() => readOwnedDesktopProcess(original.pid), (candidate) => candidate === undefined,
        "Search Desktop complete exit", 30_000);
    } catch (error) {
      const stillOwned = await readOwnedDesktopProcess(original.pid);
      if (!afterFailure && stillOwned !== undefined && stillOwned.executablePath.toLowerCase() === original.executablePath.toLowerCase()
        && stillOwned.startedAt === original.startedAt) {
        await stopDesktopProcess(original.pid);
      }
      throw new Error(afterFailure ? "Search Desktop cleanup did not finish." : "Search Desktop did not complete its normal exit.", { cause: error });
    }
  }
  desktopIdentity = undefined;
  desktop = undefined;
}

function stopDesktopProcess(pid: number): Promise<void> {
  return new Promise((resolveKill, rejectKill) => {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, timeout: 10_000 }, (error) => error ? rejectKill(error) : resolveKill());
  });
}

async function readOwnedDesktopProcess(pid: number): Promise<OwnedWindowsDesktopProcess | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid Search Desktop PID.");
  const script = `$candidate = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -ne $candidate) { [pscustomobject]@{ pid = $candidate.ProcessId; executablePath = $candidate.ExecutablePath; startedAt = $candidate.CreationDate.ToUniversalTime().ToString('O') } | ConvertTo-Json -Compress }`;
  const output = await new Promise<string>((resolveOutput, rejectOutput) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 10_000 }, (error, stdout) => error ? rejectOutput(error) : resolveOutput(stdout));
  });
  return output.trim() ? JSON.parse(output) as OwnedWindowsDesktopProcess : undefined;
}
