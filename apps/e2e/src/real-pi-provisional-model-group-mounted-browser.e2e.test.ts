import { create, fromBinary } from "@bufbuild/protobuf";
import { OperationMutationSchema, OperationState, SetWorkspaceTrustMutationSchema, SubmitOperationRequestSchema,
  TaskModelGroupSchema, TaskModelGroupStrategy } from "@joko/contracts";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mountedIt("removes the original unsent Pi task before a model group creates and runs its first input", { timeout: 120_000 }, async () => {
  const fixture = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
    providerResponder: () => ({ kind: "text", text: "Grouped input received." }) });
  let browser: Browser | undefined;
  try {
    const targetId = "workspace-real-pi";
    const inspector = await fixture.pair("Task preparation inspector");
    const trust = await submit(inspector.clients.operation, inspector.connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: create(SetWorkspaceTrustMutationSchema, { workspaceId: targetId, trusted: true }) }
    }));
    expect(trust.state).toBe(OperationState.SUCCEEDED);
    const groups = fixture.application.providerGroups!.taskModels;
    const catalog = groups.list();
    const source = catalog.sources.find(item => item.available && item.source?.backendId === "pi"
      && item.source.providerId === REAL_PI_PROVIDER_ID && item.source.modelId === REAL_PI_MODEL_ID)?.source;
    if (!source) throw new Error("The real Pi model is missing from the group source catalog.");
    groups.save(catalog.config?.revision ?? 0n, [create(TaskModelGroupSchema, { groupId: "work", name: "Work",
      strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }] })]);

    const displayName = "Task preparation browser";
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: displayName })).challenge!;
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    await page.goto(fixture.baseUrl + "/#/tasks/new?target=" + targetId, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill(displayName);
    await page.locator("form.pair-form button[type=submit]").click();

    const composer = page.locator(".new-task-composer");
    await composer.locator(".model-picker-trigger").click({ timeout: 30_000 });
    await page.getByRole("button", { name: "All models", exact: true }).click();
    await page.getByPlaceholder("Search models and Providers").fill(REAL_PI_MODEL_ID);
    await page.getByRole("option").filter({ hasText: "Joko real Pi E2E model" }).click();
    const input = "Send the prepared draft through Work";
    await composer.locator(".composer-rich-editor__content").fill(input);
    const store = fixture.application.store;
    const sessions = () => store.listSessions({ targetId }).map(({ descriptor }) => descriptor.id);
    const [preparedId] = await waitFor(async () => sessions(), ids => ids.length === 1, "a real unsent Pi task", 30_000);
    expect(store.listQueueItems({ sessionId: preparedId! })).toHaveLength(0);

    const requests: string[] = [];
    page.on("request", request => {
      if (!request.url().endsWith("/joko.v1.OperationService/SubmitOperation")) return;
      const bytes = request.postDataBuffer();
      if (!bytes) return;
      const payload = fromBinary(SubmitOperationRequestSchema, bytes).mutation?.payload;
      if (payload?.case === "deleteSession" && payload.value.sessionId === preparedId) requests.push("discard");
      if (payload?.case === "createSession" && payload.value.taskModelGroup?.groupId === "work") requests.push("create");
    });
    await composer.getByRole("combobox", { name: "Model groups", exact: true }).selectOption("group:work");
    const pane = page.locator(".session-pane[data-input-session-id]");
    try {
      await composer.locator(".send-button").click();
      await pane.getByText("Grouped input received.", { exact: true }).first().waitFor({ timeout: 40_000 });
    } catch (error) {
      console.info("Grouped Pi first input state", JSON.stringify({ requests,
        providerRequestCount: fixture.providerRequests.length,
        warnings: await page.locator(".new-task-warning").allTextContents(),
        pendingTasks: await page.locator(".new-task-outbox").allTextContents(),
        renderedTask: await pane.first().getAttribute("data-input-session-id", { timeout: 1_000 }).catch(() => undefined),
        sessions: sessions().map(id => ({ id, prepared: id === preparedId,
          queueStates: store.listQueueItems({ sessionId: id }).map(item => item.state),
          runStates: store.listRuns({ sessionId: id }).map(run => run.descriptor.state),
          interactionStatuses: store.listInteractions({ sessionId: id }).map(interaction => interaction.status)
        }))
      }));
      throw error;
    }
    const sessionId = (await pane.getAttribute("data-input-session-id"))!;
    expect(requests).toEqual(["discard", "create"]);
    expect(sessionId).not.toBe(preparedId);
    expect(sessions()).toEqual([sessionId]);
    expect(groups.binding(sessionId)?.source).toMatchObject({ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID });
    expect(store.listQueueItems({ sessionId }).map(item => item.body.text)).toEqual([input]);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});
