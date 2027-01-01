import { buildNetworkMessageLink, buildPublicProjectLink, networkGroupRoute, PermissionMode } from "@joko/contracts";
import type { ElectronApplication, Page } from "playwright-core";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID } from "./real-pi-fixture.js";

export async function publishGroupLink(manager: PairedClient, serverId: string) {
  const api = manager.clients.partnerNetwork;
  const create = async (name: string) => (await api.createPartnerNetwork({
    operationId: crypto.randomUUID(), name, displayName: "Project owner"
  })).room!;
  const target = await create("Project decisions");
  const source = await create("Project index");
  const send = async (roomId: string, text: string, threadRootId = "") => (await api.sendPartnerNetwork({
    operationId: crypto.randomUUID(), roomId, text, threadRootId
  })).message!;
  const root = await send(target.id, "Where should the report go?");
  const answer = await send(target.id, "Keep the original report here.", root.id);
  await send(target.id, "This is a different reply.", root.id);
  const position = { messageId: answer.id, threadRootId: root.id, sequence: answer.sequence };
  const href = buildNetworkMessageLink({ serverId, groupId: networkGroupRoute(target), position });
  const invalid = buildNetworkMessageLink({ serverId, groupId: networkGroupRoute(target),
    position: { ...position, sequence: position.sequence + 1n } });
  await send(source.id, "[Review the report](" + href + ") and [Incorrect position](" + invalid + ")");
  const task = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
    backendId: "pi", targetId: "workspace-real-pi", displayName: "Original report task", permissionMode: PermissionMode.AUTO,
    providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
  })));
  const address = "joko://task/" + encodeURIComponent(task) + "?server=" + encodeURIComponent(serverId);
  await send(source.id, "[Open the report task](" + address + ") and " + address);
  const project = buildPublicProjectLink({ projectId: "workspace-real-pi", serverId });
  await send(source.id, "[Report workspace](" + project + ")");
  return { target, source, answer, href, task, address, project };
}

export async function followGroupLink(page: Page, fixture: Awaited<ReturnType<typeof publishGroupLink>>, application?: ElectronApplication) {
  const { source, target, answer, href } = fixture;
  await page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: source.name }).click();
  const original = page.locator(".partner-network-main");
  await original.getByRole("heading", { name: source.name, exact: true }).waitFor();
  const button = original.getByRole("button", { name: "Review the report", exact: true });
  await button.waitFor();
  expect(await button.getAttribute("title")).toBe(href);
  const taskLink = original.getByRole("button", { name: "Open the report task", exact: true });
  await taskLink.waitFor();
  expect(await taskLink.getAttribute("title")).toBe(fixture.address);
  const rawTask = original.getByRole("button", { name: "Original report task", exact: true });
  await rawTask.waitFor({ timeout: 10_000 });
  expect(await rawTask.getAttribute("title")).toBe(fixture.address);
  const menu = page.getByRole("menu", { name: "Open link", exact: true });
  await taskLink.click({ button: "right" });
  await menu.waitFor({ timeout: 5_000 });
  expect(await menu.getByRole("menuitem").allTextContents()).toEqual(["Open in current window", "Open in new window", "Copy link"]);
  if (!application) {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
    await menu.getByRole("menuitem", { name: "Copy link", exact: true }).click();
    await menu.getByRole("status").waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fixture.address);
  }
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  expect(await taskLink.evaluate(button => button === button.ownerDocument.activeElement)).toBe(true);
  const verifyTask = async (view: Page) => {
    await view.locator('.timeline[data-timeline-session-id="' + fixture.task + '"]').waitFor();
    expect(new URL(view.url()).hash).toContain("/tasks/" + encodeURIComponent(fixture.task));
  };
  const previous = page.url();
  const verify = async (view: Page) => {
    const message = view.locator(".partner-network-thread .partner-network-mention-target");
    await message.waitFor();
    expect(await message.getAttribute("data-rendered-share-message-id")).toBe(answer.id);
    expect(await message.innerText()).toContain(answer.text);
    await view.locator(".partner-network-main").getByRole("heading", { name: target.name, exact: true }).waitFor();
  };
  if (application) {
    const [separate] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      button.click({ button: "middle", noWaitAfter: true })
    ]);
    await verify(separate);
    const query = new URL(separate.url()).searchParams;
    expect(query.get("bootPartner")).toBe(networkGroupRoute(target));
    expect(query.has("messageLink")).toBe(false);
    expect(page.url()).toBe(previous);
    await separate.close();
    const [separateTask] = await Promise.all([
      application.waitForEvent("window", { timeout: 30_000 }),
      taskLink.click({ button: "middle", noWaitAfter: true })
    ]);
    await verifyTask(separateTask);
    expect(new URL(separateTask.url()).searchParams.get("bootSession")).toBe(fixture.task);
    expect(page.url()).toBe(previous);
    await separateTask.close();
  }
  const bad = original.getByRole("button", { name: "Incorrect position", exact: true });
  await bad.click();
  await original.locator("button.timeline-reference-chip").filter({ hasText: "Incorrect position" }).getByRole("status").waitFor();
  expect(page.url()).toBe(previous);
  await button.click();
  await verify(page);
  expect(new URL(page.url()).hash).toBe("#/partners/groups/" + encodeURIComponent(networkGroupRoute(target)));
  await page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: source.name }).click();
  await taskLink.click();
  await verifyTask(page);
  await page.locator(".sidebar-partners .partner-group-directory-row").filter({ hasText: source.name }).click();
  const project = original.getByRole("button", { name: "Report workspace", exact: true });
  await project.waitFor();
  expect(await project.getAttribute("title")).toBe(fixture.project);
  const projectSource = page.url();
  await project.click({ button: "right" });
  await menu.waitFor();
  expect(await menu.getByRole("menuitem").allTextContents()).toEqual(["Locate project", "Copy link"]);
  await menu.getByRole("menuitem", { name: "Locate project", exact: true }).click();
  const header = page.locator('[data-project-header="workspace-real-pi"]');
  await page.locator('[data-project-header="workspace-real-pi"]:focus').waitFor({ timeout: 10_000 });
  expect(page.url()).toBe(projectSource);
  expect(await header.innerText()).toContain("Real Pi E2E workspace");
  await header.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy project link", exact: true }).click();
  const expected = new URL(projectSource);
  expected.search = "";
  expected.hash = "#/projects/workspace-real-pi";
  const copied = () => application ? application.evaluate(({ clipboard }) => clipboard.readText())
    : page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(copied, { timeout: 5_000 }).toBe(application ? fixture.project : expected.href);
  expect(page.url()).toBe(projectSource);
}
