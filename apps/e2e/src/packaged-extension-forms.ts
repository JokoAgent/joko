import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { ModelInputModality, OperationMutationSchema, OperationState, ProviderApiCompatibility, ProviderKind, WorkspaceKind } from "@joko/contracts";
import type { ElectronApplication, Page } from "playwright-core";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { installLibraryExtension, writeLibraryPackageCatalog } from "./extension-library-system-fixture.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

type FormResult = { ok: boolean; outcome?: string; errorCode?: string; values?: Record<string, unknown> };
const frame = "iframe.extension-main-view-page__frame";

async function focus(application: ElectronApplication, page: Page) {
  const native = await application.browserWindow(page);
  await native.evaluate(window => { window.show(); window.focus(); });
  await waitFor(() => page.evaluate(() => document.hasFocus()), Boolean, "the native Desktop document to gain focus");
}

async function showForm(origin: Page, destination: Page, title: string) {
  const dialog = destination.getByRole("dialog", { name: title, exact: true });
  // The trusted Main subscription starts asynchronously when a window gains focus.
  const deadline = Date.now() + 15_000;
  for (;;) {
    const receipt = origin.frameLocator(frame).locator("#bridge-result").evaluate((_element, title) => {
      const { jokoView } = window as unknown as { jokoView: { form(spec: unknown): Promise<FormResult> } };
      return jokoView.form({ title, extensionName: "Untrusted display name", submitText: "Save answer",
        fields: [{ type: "text", key: "label", label: "Account label", required: true }] });
    }, title);
    const outcome = await Promise.race([
      dialog.waitFor({ state: "visible", timeout: 15_000 }).then(() => undefined),
      receipt
    ]);
    if (!outcome) return { dialog, receipt };
    if (Date.now() >= deadline || !["UNAVAILABLE", "RATE_LIMITED"].includes(outcome.errorCode ?? "")) {
      throw new Error(`The packaged Desktop did not show the requested form: ${JSON.stringify(outcome)}`);
    }
    await delay(1100);
  }
}

export async function exercisePackagedExtensionForms(application: ElectronApplication, main: Page, owner: PairedClient, root: string, endpoint: string) {
  const catalogDirectory = join(root, "form-catalog");
  await writeLibraryPackageCatalog(catalogDirectory, { desktopForms: true });
  const extension = await installLibraryExtension({ catalogDirectory }, owner);
  expect(extension.permissions).toContainEqual(expect.objectContaining({ permissionId: "extension-form", granted: true }));
  const providerId = "packaged-form-model", modelId = "form-model", backendId = "pi";
  const provider = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload: { case: "upsertProvider",
    value: { provider: { providerId, displayName: "Form receiver", enabled: true, kind: ProviderKind.CUSTOM_ENDPOINT, version: { revision: { value: 0n } },
      runtimes: [{ backendId, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, endpoint, keyless: true,
        models: [{ modelId, displayName: "Form receiver", inputModalities: [ModelInputModality.TEXT], contextWindowTokens: 32_000n, maximumOutputTokens: 4096n }] }] } }
  } }));
  expect(provider.state, provider.error?.message).toBe(OperationState.SUCCEEDED);
  const target = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload: { case: "createTarget", value: {
    backendId, displayName: "Form receiver", workspace: { kind: WorkspaceKind.MANAGED_DIALOGUE, createIfMissing: true }
  } } }));
  if (target.result?.payload.case !== "target") throw new Error(target.error?.message || "The form receiver project was not created.");
  const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
    backendId, providerId, modelId, targetId: target.result.payload.value.targetId, displayName: "Receiving form window"
  })));
  await main.evaluate(id => { location.hash = "/tasks/" + encodeURIComponent(id); }, sessionId);
  await main.locator('.timeline[data-timeline-session-id="' + sessionId + '"]').waitFor();
  // Keep the installed plugin in its single main view. The separately owned task
  // document receives the form while the originating plugin continues waiting.
  await main.locator('.session-header-menu > summary[aria-haspopup="menu"]').click();
  const [second] = await Promise.all([
    application.waitForEvent("window", { timeout: 30_000 }),
    main.getByRole("menuitem", { name: /^(Open in new window|在新窗口中打开)$/u }).click({ noWaitAfter: true })
  ]);
  await second.locator('.timeline[data-timeline-session-id="' + sessionId + '"]').waitFor();
  await main.evaluate(id => { location.hash = "/extensions/" + encodeURIComponent(id); }, extension.extensionId);
  await main.frameLocator(frame).locator("#bridge-result").waitFor();
  await focus(application, second);

  const first = await showForm(main, second, "Name the account");
  expect(await first.dialog.getByText(extension.name, { exact: true }).count()).toBe(1);
  expect(await first.dialog.getByText("Untrusted display name", { exact: true }).count()).toBe(0);
  await focus(application, main);
  expect(await main.getByRole("dialog", { name: "Name the account" }).count()).toBe(0);
  expect(await first.dialog.isVisible()).toBe(true);
  await focus(application, second);
  await first.dialog.getByLabel("Account label").fill("Original request");
  await first.dialog.getByRole("button", { name: "Save answer" }).click();
  expect(await first.receipt).toEqual({ ok: true, outcome: "submit", values: { label: "Original request" } });
  await first.dialog.waitFor({ state: "hidden" });

  const pending = await showForm(main, second, "Review after closing");
  const receiver = await application.browserWindow(second);
  await receiver.evaluate(window => window.close());
  expect(await pending.receipt).toEqual({ ok: true, outcome: "cancel" });
  await waitFor(async () => second.isClosed(), Boolean, "the receiving Desktop window to close");
  await focus(application, main);
  expect(await main.getByRole("dialog", { name: "Review after closing" }).count()).toBe(0);
  const fresh = await showForm(main, main, "Review in this window");
  await fresh.dialog.getByLabel("Account label").fill("New request");
  await fresh.dialog.getByRole("button", { name: "Save answer" }).click();
  expect(await fresh.receipt).toEqual({ ok: true, outcome: "submit", values: { label: "New request" } });
}
