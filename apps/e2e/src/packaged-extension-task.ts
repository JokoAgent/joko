import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ModelInputModality, OperationMutationSchema, OperationState, ProviderApiCompatibility, ProviderKind, WorkspaceKind } from "@joko/contracts";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

export async function pluginOperation(owner: PairedClient, payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) {
  const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
  const pending = (state: OperationState) => state === OperationState.ACCEPTED || state === OperationState.RUNNING;
  const receipt = pending(operation.state)
    ? await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: operation.operationId })).operation,
      value => !!value && !pending(value.state), "the original plugin operation")
    : operation;
  if (!receipt) throw new Error("Missing packaged plugin operation.");
  expect(receipt.state, receipt.error?.message).toBe(OperationState.SUCCEEDED);
  return receipt;
}

export async function openPackagedPluginTask(page: Page, owner: PairedClient, endpoint: string, title: string) {
  const providerId = "packaged-plugin-model", modelId = "plugin-model", backendId = "pi";
  await pluginOperation(owner, { case: "upsertProvider", value: { provider: {
    providerId, displayName: title, enabled: true, kind: ProviderKind.CUSTOM_ENDPOINT, version: { revision: { value: 0n } },
    runtimes: [{ backendId, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, endpoint, keyless: true,
      models: [{ modelId, displayName: title, inputModalities: [ModelInputModality.TEXT], contextWindowTokens: 32_000n, maximumOutputTokens: 4096n }] }]
  } } });
  const target = await pluginOperation(owner, { case: "createTarget", value: {
    backendId, displayName: title, workspace: { kind: WorkspaceKind.MANAGED_DIALOGUE, createIfMissing: true }
  } });
  if (target.result?.payload.case !== "target") throw new Error("The plugin project was not created.");
  const sessionId = sessionIdFrom(await pluginOperation(owner, createSessionMutation({
    backendId, providerId, modelId, targetId: target.result.payload.value.targetId, displayName: title
  }).payload));
  // The owner's receipt can precede this window's directory update. Open the
  // actual row so a missing task cannot redirect the approval back to the list.
  await page.evaluate(() => { location.hash = "/tasks/"; });
  await page.locator(`.sidebar button.session-row__main[data-session-id="${sessionId}"]:not([data-machine-profile])`).click();
  await page.locator('.timeline[data-timeline-session-id="' + sessionId + '"]').waitFor();
  return sessionId;
}
