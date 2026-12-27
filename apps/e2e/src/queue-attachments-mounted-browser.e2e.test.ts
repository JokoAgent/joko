import { createHash, randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { BlobDisposition, EntityKind, InputPartSchema, OperationMutationSchema, OperationState, RunState, StateImpact } from "@joko/contracts";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode, waitFor } from "./fixture.js";
import {
  cancelQueuedInputMutation, createSessionMutation, pauseQueueMutation, queueItemFrom, resumeQueueMutation, sendInputMutation,
  sessionIdFrom, setQueueItemEditLockMutation, submit
} from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("withdraws and replaces only the original failed input that can be proven undispatched", { timeout: 100_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE], webDirectory });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("Original queue inspector"), store = fixture.application.store;
    const mutate = (mutation: Parameters<typeof submit>[2]) => submit(manager.clients.operation, manager.connectionId, mutation);
    const text = "The original failed queue body";
    const failed = async (label: string, dispatch: "undispatched" | "unknown" | "accepted") => {
      const sessionId = sessionIdFrom(await mutate(createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), displayName: label,
        ...(dispatch === "accepted" ? { providerId: "vision", modelId: "multimodal" } : {}) })));
      const control = (await manager.clients.queue.getQueueControl({ sessionId })).queueControl!;
      await mutate(pauseQueueMutation(control));
      const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
      const input = queueItemFrom(await mutate(sendInputMutation(sessionId, generation, text)));
      store.transaction(transaction => {
        const row = transaction.getQueueItem(input.queueItemId);
        const error = { code: "PREPARATION_DECLINED", phase: "dispatch", message: "Preparation failed", retryable: false,
          stateMayHaveChanged: dispatch === "unknown", recovery: "Review the original input before retrying." };
        const traceId = `failure:${row.operationId}`;
        if (dispatch === "accepted") {
          const backendId = transaction.getSession(sessionId).descriptor.backendId;
          const backendInstanceGeneration = transaction.getBackend(backendId).descriptor.instanceGeneration;
          transaction.setQueuePaused({ sessionId, paused: false, traceId });
          expect(transaction.claimNextQueueItem({ sessionId, backendInstanceGeneration, traceId }))
            .toMatchObject({ id: row.id, attemptId: row.attemptId, backendInstanceGeneration });
          transaction.setQueuePaused({ sessionId, paused: true, connectionId: manager.connectionId, traceId });
          transaction.updateQueueState({ queueItemId: row.id, state: "backend_accepted", traceId });
          transaction.appendEvent({ backendId, targetId: fixture.targetId(), sessionId, generation: Number(generation),
            attemptId: row.attemptId, operationId: row.operationId, runId: row.runId, traceId,
            payload: { type: "error", terminal: true, error } });
        }
        transaction.updateQueueState({ queueItemId: row.id, state: "failed", error, traceId });
        transaction.updateRunState({ runId: row.runId, state: "failed", error, traceId,
          activeAttemptId: row.attemptId, operationId: row.operationId });
        transaction.finishAttempt(row.attemptId!, error);
        if (dispatch === "accepted") {
          const next = PI_LIKE_PROFILE.models[0]!;
          transaction.updateSession(sessionId, { providerId: next.providerId, modelId: next.modelId });
        }
      });
      const wire = (await manager.clients.queue.listQueueItems({ sessionId })).queueItems.find(item => item.queueItemId === input.queueItemId)!;
      return { sessionId, input, wire };
    };
    const original = await failed("Confirmed undispatched task", "undispatched");
    const unknown = await failed("Unconfirmed dispatch task", "unknown");
    const received = await failed("Backend already accepted this input", "accepted");
    const editable = await failed("Original failed input to edit", "undispatched");
    expect(original.wire.recoverableFailedInput).toBe(true);
    expect(original.wire.retryBeforeDispatch).toBe(false);
    const rejection = { state: OperationState.FAILED,
      error: { code: "invalid_state_transition", queueImpact: StateImpact.UNCHANGED,
        nativeSessionImpact: StateImpact.UNCHANGED, workspaceImpact: StateImpact.UNCHANGED } };
    expect(store.getQueueItem(received.input.queueItemId).backendAcceptedAt).toBeDefined();
    for (const { input, sessionId, wire } of [unknown, received]) {
      expect(wire.recoverableFailedInput).toBe(false);
      const before = store.getQueueItem(input.queueItemId);
      const discard = cancelQueuedInputMutation(wire);
      if (discard.payload.case !== "cancelQueueItem") throw new Error("Missing failed input withdrawal.");
      discard.payload.value.discardFailedInput = true;
      const refused = await mutate(discard);
      expect(refused).toMatchObject(rejection);
      expect((await manager.clients.operation.getOperation({ operationId: refused.operationId })).operation).toMatchObject(rejection);
      const lock = setQueueItemEditLockMutation(wire, randomUUID(), true);
      if (lock.payload.case !== "setQueueItemEditLock") throw new Error("Missing failed input edit lock.");
      lock.payload.value.recoverFailedInput = true;
      expect(await mutate(lock)).toMatchObject(rejection);
      expect(store.listQueueItems({ sessionId })).toEqual([before]);
    }

    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(unknown.sessionId)}`);
    await pairMountedNode(page, fixture, "Queue recovery browser");
    const row = (id: string) => page.locator(`[data-queue-item-id="${id}"]`);
    const cancel = (id: string) => row(id).getByRole("button", { name: "Cancel queued input", exact: true });
    await row(unknown.input.queueItemId).waitFor();
    expect(await cancel(unknown.input.queueItemId).count()).toBe(0);
    await page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, received.sessionId);
    await row(received.input.queueItemId).waitFor();
    await page.getByText("Selected for this input · vision · multimodal", { exact: true }).waitFor();
    expect(await cancel(received.input.queueItemId).count()).toBe(0);
    expect(await row(received.input.queueItemId).getByRole("button", { name: "Edit queued input", exact: true }).count()).toBe(0);
    await page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, original.sessionId);
    await cancel(original.input.queueItemId).click();
    await expect.poll(() => store.getQueueItem(original.input.queueItemId).state).toBe("cancelled");
    await row(original.input.queueItemId).waitFor({ state: "detached" });
    expect(store.getRun(original.input.runId).descriptor).toMatchObject({ state: "failed", error: { code: "PREPARATION_DECLINED" } });
    expect(store.getQueueItem(original.input.queueItemId)).toMatchObject({ operationId: original.input.sourceId, body: { text } });
    expect(store.getQueueItem(original.input.queueItemId).backendAcceptedAt).toBeUndefined();
    expect(store.listQueueItems({ sessionId: original.sessionId })).toHaveLength(1);
    expect(store.getQueueItem(unknown.input.queueItemId)).toMatchObject({ state: "failed", error: { stateMayHaveChanged: true } });

    await page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, editable.sessionId);
    await row(editable.input.queueItemId).getByRole("button", { name: "Edit queued input", exact: true }).click();
    const replacement = "Only this edited replacement is queued";
    const editor = row(editable.input.queueItemId).getByRole("textbox", { name: "Queued input text", exact: true });
    await expect.poll(() => editor.inputValue()).toBe(text);
    await editor.fill(replacement);
    await row(editable.input.queueItemId).getByRole("button", { name: "Queue replacement input", exact: true }).click();
    const accepted = () => store.listQueueItems({ sessionId: editable.sessionId, states: ["accepted"] });
    await expect.poll(() => accepted().map(item => item.body.text)).toEqual([replacement]);
    const edited = accepted()[0]!;
    expect(store.getRun(edited.runId).descriptor).toMatchObject({ state: "queued", parentRunId: editable.input.runId });
    expect(store.getRun(editable.input.runId).descriptor).toMatchObject({ state: "failed", error: { code: "PREPARATION_DECLINED" } });
    expect(store.getQueueItem(editable.input.queueItemId)).toMatchObject({ state: "cancelled", body: { text }, operationId: editable.input.sourceId });
    expect(store.listQueueItems({ sessionId: editable.sessionId })).toHaveLength(2);
  } finally { await browser?.close(); await fixture.close(); }
});

mountedIt("adds, replaces, and clears queued attachments in place before dispatch", { timeout: 120_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "input.file", supported: true }] };
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory });
    const { clients, authKey, connectionId } = await fixture.pair("Queue attachments Owner");
    const mutate = (mutation: Parameters<typeof submit>[2]) => submit(clients.operation, connectionId, mutation);
    const sessionId = sessionIdFrom(await mutate(createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Queued attachment edits",
      providerId: "vision", modelId: "multimodal"
    })));
    const control = async () => (await clients.queue.getQueueControl({ sessionId })).queueControl!;
    await mutate(pauseQueueMutation(await control()));
    const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const originalBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jk2gAAAAASUVORK5CYII=", "base64");
    const begin = await clients.artifact.beginBlobUpload({
      fileName: "original.png", mediaType: "image/png", byteSize: BigInt(originalBytes.length),
      sha256Hex: createHash("sha256").update(originalBytes).digest("hex"), disposition: BlobDisposition.ATTACHMENT
    });
    const upload = begin.upload!;
    const uploaded = await fetch(new URL(upload.ticket!.relativeEndpoint, fixture.baseUrl), {
      method: "PUT", headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: originalBytes
    });
    expect(uploaded.ok).toBe(true);
    const originalBlob = (await clients.artifact.completeBlobUpload({ uploadId: upload.uploadId })).blob!;
    const send = sendInputMutation(sessionId, generation, "This input keeps its queue position.");
    if (send.payload.case !== "sendInput" || send.payload.value.input === undefined) throw new Error("The queue source has no input.");
    send.payload.value.input.parts.push(create(InputPartSchema, { content: { case: "image", value: { blob: originalBlob, altText: "original.png" } } }));
    const first = queueItemFrom(await mutate(send));
    const follower = queueItemFrom(await mutate(sendInputMutation(sessionId, generation, "Unchanged later input")));
    const stored = () => fixture!.application.store.getQueueItem(first.queueItemId);
    const firstIdentity = { runId: stored().runId, operationId: stored().operationId, createdAt: stored().createdAt,
      position: stored().position, disposition: stored().disposition };

    const device = "Queue attachments Browser";
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: device })).challenge!;
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill(device);
    await page.locator("form.pair-form button[type=submit]").click();

    const row = page.locator(`[data-queue-item-id="${first.queueItemId}"]`);
    const stack = page.locator(".composer-stack--with-queue").filter({ has: row });
    const joint = await stack.evaluate(element => {
      const strip = element.querySelector(":scope > .queue-strip")!;
      const composer = element.querySelector(":scope > .composer")!;
      const upper = getComputedStyle(strip), lower = getComputedStyle(composer);
      return { upper: upper.borderRadius, lower: lower.borderRadius, edges: [upper.borderBottomWidth, lower.borderTopWidth],
        gap: composer.getBoundingClientRect().top - strip.getBoundingClientRect().bottom, shadow: lower.boxShadow };
    });
    expect(joint).toMatchObject({ upper: "4px 4px 0px 0px", lower: "0px 0px 4px 4px", edges: ["0px", "1px"], shadow: "none" });
    expect(Math.abs(joint.gap)).toBeLessThan(0.5);
    const inspectorHeader = page.locator(".inspector-dock-group[data-edge] .inspector-dock-group__header").first();
    const openedInspector = !(await inspectorHeader.isVisible());
    if (openedInspector) {
      const openDetails = page.getByRole("button", { name: "Open details", exact: true }).first();
      await Promise.any([
        inspectorHeader.waitFor({ state: "visible", timeout: 15_000 }),
        openDetails.waitFor({ state: "visible", timeout: 15_000 }).then(() => openDetails.click())
      ]);
      await inspectorHeader.waitFor({ state: "visible" });
    }
    try {
      const inspectorJoint = await inspectorHeader.evaluate(header => {
        const activeTab = header.querySelector<HTMLElement>(".inspector-tab.is-active")!;
        const actionButton = header.querySelector<HTMLElement>(":scope > .icon-button, :scope > .inspector-menu .icon-button")!;
        const headerStyle = getComputedStyle(header), tabStyle = getComputedStyle(activeTab);
        const standardBottomDelta = Math.abs(header.getBoundingClientRect().bottom - activeTab.getBoundingClientRect().bottom);
        const previousPlatform = document.documentElement.dataset.desktopPlatform;
        document.documentElement.dataset.desktopPlatform = "darwin";
        header.closest(".inspector-dock-group")?.setAttribute("data-test-prev-edge", header.closest(".inspector-dock-group")?.getAttribute("data-edge") ?? "");
        header.closest(".inspector-dock-group")?.setAttribute("data-edge", "top");
        try {
          const darwinHeaderRect = header.getBoundingClientRect();
          const darwinTabRect = activeTab.getBoundingClientRect();
          const darwinActionRect = actionButton.getBoundingClientRect();
          return {
            standardBottomDelta,
            darwinHeight: Math.round(darwinHeaderRect.height),
            darwinBottomDelta: Math.abs(darwinHeaderRect.bottom - darwinTabRect.bottom),
            darwinActionCenterDelta: Math.abs((darwinActionRect.top + darwinActionRect.bottom) / 2 - (darwinHeaderRect.top + darwinHeaderRect.bottom) / 2),
            headerBorderBottom: headerStyle.borderBottomWidth,
            headerShadow: headerStyle.boxShadow,
            tabRadius: tabStyle.borderRadius,
            tabTopBorder: tabStyle.borderTopWidth,
            tabBottomBorder: tabStyle.borderBottomWidth
          };
        } finally {
          const group = header.closest(".inspector-dock-group");
          const prevEdge = group?.getAttribute("data-test-prev-edge");
          if (group && prevEdge) { group.setAttribute("data-edge", prevEdge); group.removeAttribute("data-test-prev-edge"); }
          if (previousPlatform === undefined) delete document.documentElement.dataset.desktopPlatform;
          else document.documentElement.dataset.desktopPlatform = previousPlatform;
        }
      });
      expect(inspectorJoint).toMatchObject({
        darwinHeight: 46,
        headerBorderBottom: "0px",
        tabRadius: "2px 2px 0px 0px",
        tabTopBorder: "2px",
        tabBottomBorder: "0px"
      });
      expect(inspectorJoint.headerShadow).toContain("inset");
      expect(inspectorJoint.standardBottomDelta).toBeLessThan(0.5);
      expect(inspectorJoint.darwinBottomDelta).toBeLessThan(0.5);
      expect(inspectorJoint.darwinActionCenterDelta).toBeLessThanOrEqual(1);
    } finally {
      if (openedInspector) {
        const closeDetails = page.locator(".inspector-dock-group[data-edge]").getByRole("button", { name: "Close details", exact: true }).first();
        if (await closeDetails.isVisible()) await closeDetails.click();
      }
    }
    const editor = row.locator("form.queue-strip__editor");
    const editButton = row.getByRole("button", { name: "Edit queued input", exact: true });
    const findPublic = async () => (await clients.queue.listQueueItems({ sessionId })).queueItems.find(item => item.queueItemId === first.queueItemId);
    const openEditor = async () => {
      await waitFor(async () => {
        const item = await findPublic();
        const browser = await editButton.evaluateAll(nodes => nodes.map(node => ({ disabled: (node as HTMLButtonElement).disabled,
          reason: node.closest(".tip-anchor--disabled")?.getAttribute("aria-label") })));
        const leaseOps = fixture!.application.store.listOperations({ limit: 24 }).filter(operation => operation.kind === "setQueueItemEditLock")
          .map(({ status, error }) => {
            const details = error !== null && typeof error === "object" ? error : {};
            return { status, code: "code" in details && typeof details.code === "string" ? details.code : undefined,
              message: "message" in details && typeof details.message === "string" ? details.message : undefined };
          });
        return { publicItem: item === undefined ? undefined : { editLocked: item.editLocked, state: item.state, mode: item.deliveryMode }, browser, leaseOps };
      }, value => value.publicItem?.editLocked === false && value.browser[0]?.disabled === false, "the original queued input to be editable again");
      await editButton.click();
    };
    const saveButton = editor.getByRole("button", { name: "Save", exact: true });
    const remove = (name: string) => editor.getByRole("button", { name: `Remove ${name} from queued input`, exact: true }).click();
    const pick = async (name: string, content: string): Promise<void> => {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"), editor.getByRole("button", { name: "Attach image or file", exact: true }).click()
      ]);
      await chooser.setFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
    };
    const attachmentNames = () => [...stored().body.images, ...stored().body.files].map(part => part.blob.fileName);
    const expectSaved = async (names: readonly string[]): Promise<void> => {
      await editor.waitFor({ state: "hidden" });
      expect(attachmentNames()).toEqual(names);
      expect(stored()).toMatchObject(firstIdentity);
      expect(fixture!.application.store.listQueueItems({ sessionId, states: ["accepted"] }).map(item => item.id))
        .toEqual([first.queueItemId, follower.queueItemId]);
    };
    await openEditor();
    await pick("retained.txt", "The retained file.");
    await saveButton.click();
    await expectSaved(["original.png", "retained.txt"]);
    expect(stored().body.images[0]?.blob.id).toBe(originalBlob.blobId);

    await openEditor();
    await remove("original.png");
    await pick("replacement.txt", "The replacement file.");
    await page.route("**/v1/blobs/upload/**", route => route.fulfill({ status: 503 }), { times: 1 });
    const uploadFailure = page.waitForResponse(response => response.status() === 503 && response.request().method() === "PUT");
    await saveButton.click();
    await uploadFailure;
    expect(attachmentNames()).toEqual(["original.png", "retained.txt"]);
    await editor.getByText("replacement.txt", { exact: true }).waitFor();
    await saveButton.click();
    await expectSaved(["retained.txt", "replacement.txt"]);

    await openEditor();
    await remove("retained.txt");
    await remove("replacement.txt");
    await saveButton.click();
    await expectSaved([]);
    expect(stored().body.text).toBe("This input keeps its queue position.");

    const finalText = "Only this file may reach the Backend.";
    await openEditor();
    await editor.getByRole("textbox", { name: "Queued input text", exact: true }).fill("");
    expect(await saveButton.isDisabled()).toBe(true);
    await pick("final.txt", finalText);
    await saveButton.click();
    await expectSaved(["final.txt"]);
    expect(stored().body.text).toBe("");
    expect(fixture.adapter(profile.id).sendCalls).toHaveLength(0);

    const current = (await waitFor(findPublic, item => item !== undefined && !item.editLocked, "the saved Queue lock to release"))!;
    const lockToken = randomUUID();
    await mutate(setQueueItemEditLockMutation(current, lockToken, true));
    const actualBlob = current.input?.parts.find(part => part.content.case === "file")?.content;
    if (actualBlob?.case !== "file") throw new Error("The saved input has no Blob.");
    const edit = create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.QUEUE_ITEM, id: current.queueItemId },
        expectedRevision: current.version!.revision, expectedGeneration: current.version!.generation }],
      payload: { case: "editQueueItem", value: { queueItemId: current.queueItemId, lockToken,
        input: { parts: [{ content: { case: "file", value: { ...actualBlob.value, sha256Hex: "0".repeat(64) } } }] } } }
    });
    await expect(mutate(edit)).rejects.toThrow("completed attachment upload");
    const version = edit.preconditions[0]!;
    version.expectedRevision = { ...version.expectedRevision!, value: version.expectedRevision!.value - 1n };
    await expect(mutate(edit)).rejects.toThrow("Revision precondition failed");
    expect(attachmentNames()).toEqual(["final.txt"]);
    await mutate(setQueueItemEditLockMutation(current, lockToken, false));

    await browser.close();
    browser = undefined;
    const rootDirectory = fixture.rootDirectory;
    await fixture.close({ removeRoot: false });
    fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory, rootDirectory });
    expect(stored()).toMatchObject(firstIdentity);
    expect(attachmentNames()).toEqual(["final.txt"]);
    expect(fixture.application.store.getArtifact(originalBlob.blobId).blob.sha256).toBe(originalBlob.sha256Hex);
    const recovered = fixture.clients(authKey);
    const restoredControl = (await recovered.queue.getQueueControl({ sessionId })).queueControl!;
    await submit(recovered.operation, connectionId, resumeQueueMutation(restoredControl));
    await waitFor(() => recovered.run.getRun({ runId: first.runId }), value => value.run?.state === RunState.SUCCEEDED, "the in-place edited Run");
    const sent = fixture.adapter(profile.id).sendCalls[0];
    expect(sent).toMatchObject({ text: "", images: [], files: [{ blob: { id: actualBlob.value.blobId,
      fileName: "final.txt", sha256: createHash("sha256").update(finalText).digest("hex") } }] });
    const { ticket } = await recovered.artifact.getBlobDownloadTicket({ blobId: actualBlob.value.blobId });
    const downloaded = await fetch(new URL(ticket!.relativeEndpoint, fixture.baseUrl), { headers: { authorization: `Bearer ${authKey}` } });
    expect(downloaded.ok).toBe(true);
    expect(await downloaded.text()).toBe(finalText);
  } finally {
    await browser?.close();
    await fixture?.close({ removeRoot: true });
  }
});
