import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { Code } from "@connectrpc/connect";
import { DeviceKind } from "@joko/contracts";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";
import { firstNativePairedDraft, nativeMobileDraftFixture, secondNativePairedDraft } from "./native-mobile-draft-fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const mounted = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mounted("keeps consecutive paired revisions, clears and structured route references in the original mounted editor", { timeout: 120_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!) });
  try {
    await mkdir(resolve(fixture.workspaceDirectory, "docs"));
    const manager = await fixture.pair("Draft fixture manager", DeviceKind.WEB);
    const targetId = fixture.targetId(), { backendId } = fixture.application.store.getTarget(targetId).descriptor;
    const title = "Original paired editor";
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId, targetId, displayName: title })));
    const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const deviceDisplayName = "Paired phone editor";
    const { challenge } = await fixture.anonymous.connection.beginPairing({ deviceDisplayName });
    const { result } = await fixture.anonymous.connection.completePairing({ deviceKind: DeviceKind.MOBILE,
      deviceDisplayName, deviceNameSource: { defaultDisplayName: deviceDisplayName }, platform: "ios",
      challengeId: challenge!.challengeId, humanCode: fixture.pairingCode(challenge!.challengeId) });
    expect(result?.authKey).toBeTruthy();
    const mobileClients = fixture.clients(result!.authKey);
    const mobileEditor = nativeMobileDraftFixture(fixture, { clients: mobileClients }, sessionId);
    const auditDraft = nativeMobileDraftFixture(fixture, manager, sessionId);
    const scope = { sessionId, generation };

    const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
      await page.goto(`${fixture.baseUrl}/#/tasks/new`, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, fixture, "Paired Chromium editor");
      await page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, sessionId);
      const pane = page.getByRole("main", { name: title, exact: true });
      await pane.waitFor();
      expect(await pane.getAttribute("data-input-session-id")).toBe(sessionId);
      const editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
      await editor.waitFor();
      const waitForText = (text: string) => expect.poll(() => editor.textContent(), { timeout: 15_000 }).toBe(text);

      let revision = await mobileEditor.waitForEmpty();
      expect(revision).toBe(0n);
      for (const text of [firstNativePairedDraft, secondNativePairedDraft]) {
        revision = await mobileEditor.write(revision, text);
        expect(await auditDraft.waitForMobileText(text, revision - 1n)).toBe(revision);
        await waitForText(text);
      }

      expect(await mobileEditor.write(revision)).toBe(3n);
      await waitForText("");

      const text = "Reply drafted in Chromium";
      await editor.fill(text);
      await expect.poll(async () => (await mobileClients.composerDraft.getComposerDraft({ ...scope, includeDraft: true })).state, { timeout: 15_000 })
        .toMatchObject({ revision: 4n, draft: { spans: [{ value: { case: "text", value: text } }] } });

      const routes = await mobileEditor.writeRoutes(4n, "docs");
      await expect(mobileClients.composerDraft.getComposerDraft({ ...scope, includeDraft: true })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const references = routes.draft.spans.flatMap(span => span.value.case === "routeReference" ? [span.value.value] : []);
      for (const reference of references) {
        const chip = editor.locator(`.composer-route-reference-chip[data-kind="${reference.kind}"]`);
        expect(await chip.getAttribute("data-display")).toBe(reference.display || reference.relativePath);
        expect(await chip.getAttribute("data-reference")).toBe(reference.relativePath || reference.targetId);
      }
      await editor.evaluate(element => {
        element.focus();
        const selection = element.ownerDocument.getSelection()!;
        selection.selectAllChildren(element);
        selection.collapseToEnd();
      });
      await page.keyboard.insertText(" verified from Web");
      const readRouteEdit = async () => {
        const { state } = await mobileClients.composerDraft.getComposerDraft({ ...scope, includeDraft: true, supportsRouteReferences: true });
        return { revision: state?.revision, spans: state?.draft?.spans };
      };
      await expect.poll(readRouteEdit, { timeout: 15_000 }).toEqual({ revision: routes.revision + 1n,
        spans: [...routes.draft.spans.slice(0, -1), expect.objectContaining({ value: { case: "text", value: " Draft notes verified from Web" } })] });
      expect(fixture.application.store.listRuns({ sessionId })).toEqual([]);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

mounted("publishes the retained draft on the original task after leaving the offline editor and reopening Chromium", { timeout: 120_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!) });
  let release: (() => void) | undefined;
  try {
    const manager = await fixture.pair("Background draft observer", DeviceKind.WEB);
    const targetId = fixture.targetId(), { backendId } = fixture.application.store.getTarget(targetId).descriptor;
    const title = "Background paired draft";
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ targetId, backendId, displayName: title })));
    const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const read = async () => (await manager.clients.composerDraft.getComposerDraft({ sessionId, generation, includeDraft: true })).state;
    const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
      const page = await context.newPage();
      await page.goto(`${fixture.baseUrl}/#/tasks/new`, { waitUntil: "domcontentloaded" });
      const browserName = "Background Chromium editor";
      await pairMountedNode(page, fixture, browserName);
      const openTask = () => page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, sessionId);
      const leaveTask = () => page.evaluate(() => { location.hash = "/settings"; });
      await openTask();
      const editor = page.getByRole("main", { name: title, exact: true }).locator(".composer-rich-editor__content[contenteditable=true]");
      await editor.waitFor();
      const paired = fixture.application.store.listConnections().filter(connection => connection.name === browserName && connection.state === "active");
      expect(paired).toHaveLength(1);
      await context.setOffline(true);
      release = fixture.suspendPublicClientConnection(paired[0]!.id);
      await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
      const text = "Save this edit while the original node is offline";
      await editor.fill(text);
      await leaveTask();
      await editor.waitFor({ state: "detached" });
      await openTask();
      await expect.poll(() => editor.textContent(), { timeout: 10_000 }).toBe(text);
      await leaveTask();
      await editor.waitFor({ state: "detached" });
      await page.close();
      expect(await read()).toMatchObject({ revision: 0n, digest: "" });

      release(); release = undefined;
      await context.setOffline(false);
      const reopened = await context.newPage();
      await reopened.goto(`${fixture.baseUrl}/#/settings`, { waitUntil: "domcontentloaded" });
      await expect.poll(read, { timeout: 20_000 }).toMatchObject({ revision: 1n, writerDeviceId: paired[0]!.deviceId,
        draft: { spans: [{ value: { case: "text", value: text } }] } });
      expect(await reopened.locator(".composer-rich-editor__content").count()).toBe(0);
      expect(fixture.application.store.listRuns({ sessionId })).toEqual([]);
    } finally { await browser.close(); }
  } finally { release?.(); await fixture.close(); }
});
