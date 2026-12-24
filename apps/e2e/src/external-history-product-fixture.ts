import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { fromBinary } from "@bufbuild/protobuf";
import { ListSessionTimelineRequestSchema, ListSessionTimelineResponseSchema, MessageRole } from "@joko/contracts";
import type { Locator, Page, Response } from "playwright-core";
import { expect } from "vitest";

import { RealPiSystemFixture } from "./real-pi-fixture.js";

export async function withExternalHistoryProductFixture(
  webDirectory: string | undefined,
  exercise: (fixture: RealPiSystemFixture, verifyImports: (page: Page) => Promise<void>) => Promise<void>
): Promise<void> {
  const home = await realpath(homedir());
  const prefix = "joko-history-home-e2e-";
  const root = await realpath(await mkdtemp(join(home, prefix)));
  if (dirname(root) !== home || !basename(root).startsWith(prefix)) throw new Error("Unexpected history fixture directory.");
  let fixture: RealPiSystemFixture | undefined;
  try {
    const active = fixture = await RealPiSystemFixture.start({ rootDirectory: root, webDirectory,
      workspaceTrusted: true, agentImportSources: { home: root, environment: {} } });
    const sources = join(root, ".pi", "agent", "sessions");
    await mkdir(sources, { recursive: true });
    const originals = new Map<string, string>();
    const seed = async (id: string, title: string, cwd: string, modified: Date) => {
      const timestamp = modified.toISOString();
      const bytes = [JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }),
        JSON.stringify({ type: "message", id: "original-user", parentId: null, timestamp, message: {
          role: "user", content: title, timestamp: modified.getTime()
        } })].join("\n") + "\n";
      const path = join(sources, `${id}.jsonl`);
      await writeFile(path, bytes);
      await utimes(path, modified, modified);
      originals.set(path, bytes);
    };
    for (const index of [1, 2, 3, 4]) {
      await seed(`home-${index}`, `History from project task ${index}`, active.workspaceDirectory, new Date(Date.UTC(2026, 11, 12, 12, index)));
    }
    await exercise(active, async page => {
      await page.evaluate(() => { location.hash = "/tasks/new?dialogue=pi"; });
      await verifyHomeImport(page, active);

      const neighbor = join(root, "workspace-neighbor");
      await mkdir(neighbor);
      const now = Date.now();
      for (const [id, title, days, cwd] of [
        ["recent", "Scoped history recent", 4, active.workspaceDirectory],
        ["monthly", "Scoped history monthly", 21, active.workspaceDirectory],
        ["older", "Scoped history older", 45, active.workspaceDirectory],
        ["neighbor", "Scoped history neighbor", 2, neighbor]
      ] as const) await seed(`scoped-${id}`, title, cwd, new Date(now - days * 86_400_000));

      await verifyProjectImport(page, active);
      expect(active.providerRequests).toHaveLength(0);
      for (const [path, original] of originals) expect(await readFile(path, "utf8")).toBe(original);
    });
  } finally {
    try { await fixture?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
}

async function verifyHomeImport(page: Page, fixture: RealPiSystemFixture): Promise<void> {
  const card = page.getByRole("region", { name: "Import existing tasks" });
  const start = card.getByRole("button", { name: "Import 3 recent tasks", exact: true });
  await start.waitFor();
  expect(await card.locator("li strong").allTextContents()).toEqual([4, 3, 2].map(index => `History from project task ${index}`));
  expect(fixture.application.store.listSessions()).toHaveLength(0);
  await start.click();
  await page.waitForURL(/#\/settings\/import\?job=[a-z0-9-]+/u);
  const panel = page.getByTestId("external-import-job");
  await panel.getByText("Import finished: 3 ready · 0 need folder · 0 failed", { exact: true }).waitFor();
  const historyTitle = "History from project task 4";
  const imported = fixture.application.store.listSessions().find(session => session.descriptor.title === historyTitle);
  expect(imported).toBeDefined();
  await verifyOpenHistory(page, fixture, panel.getByTestId("external-import-item-pi:home-4").getByRole("button", { name: "Open task", exact: true }),
    historyTitle, imported!.descriptor.id);
  await page.evaluate(() => { location.hash = "/settings/import"; });
  await panel.getByText("Import finished: 3 ready · 0 need folder · 0 failed", { exact: true }).waitFor();
  await panel.getByTestId("external-import-item-pi:home-4").getByText(historyTitle, { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Done & rescan", exact: true }).click();
  const remaining = page.getByTestId("external-session-import-panel")
    .getByRole("checkbox", { name: "History from project task 1", exact: true });
  await remaining.waitFor();
  await page.evaluate(() => { location.hash = "/projects/workspace-real-pi"; });
  await remaining.waitFor({ state: "detached" });
  await page.evaluate(() => { location.hash = "/settings/import"; });
  await remaining.waitFor();
  expect(await panel.count()).toBe(0);
  expect(fixture.application.store.listSessions()).toHaveLength(3);
}

async function verifyProjectImport(page: Page, fixture: RealPiSystemFixture): Promise<void> {
  await page.evaluate(() => { location.hash = "/projects/workspace-real-pi"; });
  const card = page.locator(".project-card").filter({ has: page.getByRole("heading", { name: "Real Pi E2E workspace", exact: true }) });
  await card.getByRole("button", { name: "Import tasks", exact: true }).click();
  await page.waitForURL(/#\/settings\/import\?project=workspace-real-pi$/u);
  const panel = page.getByTestId("external-session-import-panel");
  await panel.getByRole("searchbox", { name: "Filter by title, project, or path" }).fill("Scoped history");
  await panel.getByRole("checkbox", { name: "Scoped history recent", exact: true }).waitFor();
  const visible = () => panel.getByRole("checkbox", { name: /^Scoped history /u }).evaluateAll(els =>
    els.map(el => el.getAttribute("aria-label")).sort());
  await expect.poll(visible).toEqual(["Scoped history monthly", "Scoped history older", "Scoped history recent"]);
  await panel.getByRole("radio", { name: "Last 7 days", exact: true }).click();
  await expect.poll(visible).toEqual(["Scoped history recent"]);
  await panel.getByRole("radio", { name: "Last 30 days", exact: true }).click();
  await expect.poll(visible).toEqual(["Scoped history monthly", "Scoped history recent"]);
  await panel.getByRole("button", { name: "Select tasks from the last 7 days", exact: true }).click();
  await panel.getByRole("button", { name: "Import selected (1)", exact: true }).click();
  const batch = panel.getByTestId("external-import-job");
  await batch.getByText("Import finished: 1 ready · 0 need folder · 0 failed", { exact: true }).waitFor();
  const historyTitle = "Scoped history recent";
  const sessions = fixture.application.store.listSessions();
  expect(sessions).toHaveLength(4);
  const imported = sessions.find(session => session.descriptor.title === historyTitle);
  expect(imported?.descriptor).toMatchObject({
    backendId: "pi", targetId: "workspace-real-pi"
  });
  await verifyOpenHistory(page, fixture, batch.getByTestId("external-import-item-pi:scoped-recent").getByRole("button", { name: "Open task", exact: true }),
    historyTitle, imported!.descriptor.id);
}

async function verifyOpenHistory(page: Page, fixture: RealPiSystemFixture, open: Locator, title: string, sessionId: string): Promise<void> {
  const task = page.getByRole("main", { name: title, exact: true });
  const timeline = task.locator(".timeline");
  const receipts: { status: number; events?: number; original?: boolean }[] = [];
  const recordTimelinePage = (response: Response) => {
    if (new URL(response.url()).pathname !== "/joko.v1.SessionService/ListSessionTimeline") return;
    const body = response.request().postDataBuffer();
    if (!body) return;
    try { if (fromBinary(ListSessionTimelineRequestSchema, body).sessionId !== sessionId) return; }
    catch { return; }
    const receipt: typeof receipts[number] = { status: response.status() };
    receipts.push(receipt);
    if (!response.ok()) return;
    void response.body().then(bytes => {
      const { events } = fromBinary(ListSessionTimelineResponseSchema, bytes);
      receipt.events = events.length;
      receipt.original = events.some(event => {
        const message = event.payload?.kind;
        return message?.case === "messageStarted" && message.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === title)
          || message?.case === "messageCompleted" && message.value.role === MessageRole.USER
          && message.value.blocks.some(block => block.content.case === "text" && block.content.value === title);
      });
    }).catch(() => {});
  };
  page.on("response", recordTimelinePage);
  try {
    await open.click();
    await task.waitFor();
    expect(await task.getAttribute("data-input-session-id")).toBe(sessionId);
    await timeline.getByText(title, { exact: true }).waitFor();
  } catch (error) {
    const store = fixture.application.store;
    const storedEvents = store.listEvents({ sessionId });
    const visibleEvents = store.listEvents({ sessionId, activeNativeTimeline: true });
    const originalInStore = (events: typeof storedEvents) => events.some(event =>
      event.payload.type === "message_complete" && event.payload.role === "user"
      && event.payload.blocks.some(block => block.kind === "text" && block.text === title));
    const current = store.getSession(sessionId).descriptor;
    const view = await timeline.evaluate(node => ({ text: node.textContent?.slice(0, 1000), busy: node.getAttribute("aria-busy"),
      height: node.clientHeight, rows: node.querySelectorAll(".timeline__virtual > *").length }), undefined, { timeout: 1000 }).catch(() => undefined);
    throw new Error(`Imported task ${sessionId} did not show its original user message. ${JSON.stringify({
      generation: current.binding.generation, stored: originalInStore(storedEvents), visibleInStore: originalInStore(visibleEvents),
      events: storedEvents.map(event => [event.payload.type, event.generation, visibleEvents.some(visible => visible.id === event.id),
        event.payload.type === "native_session_changed" ? event.payload.opaqueRef === current.binding.opaqueRef : undefined]), receipts, view
    })}`, { cause: error });
  } finally { page.off("response", recordTimelinePage); }
}
