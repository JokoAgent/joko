import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { DeviceKind } from "@joko/contracts";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode } from "./fixture.js";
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
        await auditDraft.assertTextAtRevision(revision, text);
      }

      expect(await mobileEditor.write(revision)).toBe(3n);
      await waitForText("");
      await expect(auditDraft.assertTextAtRevision(revision, secondNativePairedDraft)).rejects.toThrow("original paired draft changed");

      const text = "Reply drafted in Chromium";
      await editor.fill(text);
      await expect.poll(async () => (await mobileClients.composerDraft.getComposerDraft({ ...scope, includeDraft: true })).state, { timeout: 15_000 })
        .toMatchObject({ revision: 4n, draft: { spans: [{ value: { case: "text", value: text } }] } });

      const routes = await mobileEditor.writeRoutes(4n, "docs");
      expect(routes.revision).toBe(5n);
      for (const client of [mobileClients, manager.clients]) {
        const { state } = await client.composerDraft.getComposerDraft({ ...scope, includeDraft: true });
        expect(state?.revision).toBe(routes.revision);
        expect(state?.draft).toEqual(routes.draft);
      }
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
        const { state } = await mobileClients.composerDraft.getComposerDraft({ ...scope, includeDraft: true });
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
  const openBrowser = () => chromium.launchPersistentContext(resolve(fixture.rootDirectory, "background-draft-browser"), {
    executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true, viewport: { width: 1440, height: 900 }, locale: "en-US"
  });
  let context: BrowserContext | undefined, release: (() => void) | undefined;
  try {
    const manager = await fixture.pair("Background draft observer", DeviceKind.WEB);
    const targetId = fixture.targetId(), { backendId } = fixture.application.store.getTarget(targetId).descriptor;
    const title = "Background paired draft";
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ targetId, backendId, displayName: title })));
    const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const read = async () => (await manager.clients.composerDraft.getComposerDraft({ sessionId, generation, includeDraft: true })).state;
    const baseline = "Original draft from the paired node";
    const revision = await nativeMobileDraftFixture(fixture, manager, sessionId).write(0n, baseline);
    context = await openBrowser();
    const page = await context.newPage();
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    const browserName = "Background Chromium editor";
    await pairMountedNode(page, fixture, browserName);
    const openTask = () => page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, sessionId);
    const leaveTask = () => page.evaluate(() => { location.hash = "/settings"; });
    const editor = page.getByRole("main", { name: title, exact: true }).locator(".composer-rich-editor__content[contenteditable=true]");
    await expect.poll(() => editor.textContent(), { timeout: 15_000 }).toBe(baseline);
    await expect.poll(() => retainedPairedDraft(page, sessionId)).toMatchObject({ checkpoint: revision.toString() });
    const paired = fixture.application.store.listConnections().filter(connection => connection.name === browserName && connection.state === "active");
    expect(paired).toHaveLength(1);
    await context.setOffline(true);
    release = fixture.suspendPublicClientConnection(paired[0]!.id);
    await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
    const text = "Save this edit while the original node is offline";
    await editor.fill(text);
    await leaveTask();
    await editor.waitFor({ state: "detached" });
    await expect.poll(() => retainedPairedDraft(page, sessionId)).toMatchObject({ pending: { id: sessionId, backendId, targetId, generation } });
    await openTask();
    await expect.poll(() => editor.textContent(), { timeout: 10_000 }).toBe(text);
    const retained = await retainedPairedDraft(page, sessionId);
    expect(retained).toMatchObject({ checkpoint: revision.toString(), pending: { id: sessionId, backendId, targetId, generation } });
    await leaveTask();
    await editor.waitFor({ state: "detached" });
    expect(await retainedPairedDraft(page, sessionId)).toEqual(retained);
    await context.close(); context = undefined;
    expect(await read()).toMatchObject({ revision, draft: { spans: [{ value: { case: "text", value: baseline } }] } });

    release(); release = undefined;
    context = await openBrowser();
    const reopened = await context.newPage();
    await reopened.goto(`${fixture.baseUrl}/#/settings`, { waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(reopened, fixture.baseUrl);
    await expect.poll(read, { timeout: 20_000 }).toMatchObject({ revision: revision + 1n, writerDeviceId: paired[0]!.deviceId,
      draft: { spans: [{ value: { case: "text", value: text } }] } });
    await expect.poll(() => retainedPairedDraft(reopened, sessionId)).toEqual({ checkpoint: (revision + 1n).toString() });
    expect(new URL(reopened.url()).hash).toContain("/settings");
    expect(await reopened.locator(".composer-rich-editor__content").count()).toBe(0);
    expect(fixture.application.store.listRuns({ sessionId })).toEqual([]);
  } finally { release?.(); await context?.close(); await fixture.close(); }
});

function retainedPairedDraft(page: Page, sessionId: string) {
  return page.evaluate(id => new Promise<{ checkpoint?: string; pending?: unknown }>((resolve, reject) => {
    const opening = indexedDB.open("joko-ui");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result, transaction = db.transaction("drafts"), request = transaction.objectStore("drafts").openCursor();
      const state: { checkpoint?: string; pending?: unknown } = {};
      request.onsuccess = () => {
        const row = request.result;
        if (!row) return;
        const key = String(row.key), checkpoint = key.indexOf("\u0000paired:");
        if (key.startsWith("paired-outbox:") && row.value.id === id) state.pending = row.value;
        if (key.startsWith("[") && checkpoint > 0 && JSON.parse(key.slice(0, checkpoint))[2] === id) state.checkpoint = row.value.revision;
        row.continue();
      };
      transaction.oncomplete = () => { db.close(); resolve(state); };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
    };
  }), sessionId);
}
