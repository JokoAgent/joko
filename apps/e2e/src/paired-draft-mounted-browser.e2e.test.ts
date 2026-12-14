import { resolve } from "node:path";

import { create } from "@bufbuild/protobuf";
import { DeviceKind, PairedComposerDraftSchema } from "@joko/contracts";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const mounted = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mounted("keeps a mounted editor synchronized through consecutive paired edits, a clear and a local reply draft", { timeout: 120_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!) });
  try {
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
    const peer = fixture.clients(result!.authKey).composerDraft;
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

      for (const [expectedRevision, text] of [[0n, "First edit from the paired phone"], [1n, "Second edit while the task stays open"]] as const) {
        const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }] });
        const { state: acknowledgement } = await peer.writeComposerDraft({ ...scope, expectedRevision, change: { case: "save", value: draft } });
        expect(acknowledgement?.revision).toBe(expectedRevision + 1n);
        await waitForText(text);
      }

      const { state: acknowledgement } = await peer.writeComposerDraft({ ...scope, expectedRevision: 2n, change: { case: "clear", value: true } });
      expect(acknowledgement).toMatchObject({ revision: 3n, digest: "" });
      await waitForText("");

      const text = "Reply drafted in Chromium";
      await editor.fill(text);
      await expect.poll(async () => (await peer.getComposerDraft({ ...scope, includeDraft: true })).state, { timeout: 15_000 })
        .toMatchObject({ revision: 4n, draft: { spans: [{ value: { case: "text", value: text } }] } });
      expect(fixture.application.store.listRuns({ sessionId })).toEqual([]);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});
