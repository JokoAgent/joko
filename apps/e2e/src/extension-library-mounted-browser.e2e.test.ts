import { basename, join, resolve } from "node:path";
import { mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Code } from "@connectrpc/connect";
import { followTaskActivity, rejectedScreenInputGeometry, type TaskActivityPort } from "@joko/connection-transport";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import {
  decodeExtensionFormValues, encodeExtensionFormValues, EXTENSION_CARD_IMAGE_PLACEHOLDER, EXTENSION_COMPOSER_PET_PERMISSION,
  extensionAppearancePermission, EXTENSION_HOST_UI_VISIBILITY_PERMISSION, EXTENSION_COMPOSER_DRAFT_PERMISSION, EXTENSION_HOST_UI_CONTEXT_PERMISSION, EXTENSION_HOST_UI_PERMISSION, EXTENSION_LIVE_SCREEN_PERMISSION,
  EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_LIVE_STATUS_PERMISSION, extensionMessagePermission,
  CompletePairingResponseSchema, DeviceKind, EXTENSION_REMOTE_STATUS_PERMISSION, OpenExtensionHostUiRequestSchema,
  ExtensionCardServiceDispatchTaskShortcutRequestSchema, ExtensionCardServiceDispatchTaskShortcutResponseSchema,
  ExtensionCardServiceReadMediaRequestSchema, ExtensionCardServiceReadMediaResponseSchema,
  InteractionState, ModelInputModality, OperationMutationSchema, OperationState, PermissionDecisionKind, ProviderApiCompatibility, ProviderKind, RunState,
  PermissionMode, PhoneDiagnosticDecision, encodeMobileDiagnosticJournal, readPluginSettingSnapshot, NewTaskCheckoutMode, TargetBranchCheckoutStrategy, TaskModelGroupSchema, TaskModelGroupStrategy
} from "@joko/contracts";
import { createE2eClients } from "./connect-clients.js";
import { RunningPeerAgent, authorizePeer, createPeerTargetMutation, requiredRoute, stopPeerBroker, waitForPeer } from "./device-peer-system-fixture.js";

import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { CallExtensionLibraryRequestSchema, ExtensionLibraryCallSchema, type ExtensionCatalogEntry } from "@joko/contracts";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ExtensionLibrarySystemFixture,
  installLibraryExtension,
  writeLibraryPackageCatalog
} from "./extension-library-system-fixture.js";
import { closeCompactNavigationDrawer, OrchestratorE2eFixture, reconnectSavedMountedNode, waitFor } from "./fixture.js";
import { archiveMutation, createSessionMutation, deleteMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";
import { diagnosticsPrompt, diagnosticsPurpose, provisionMobileComputer } from "./native-mobile-computer-fixture.js";
import { exercisePairedPluginTask } from "./extension-paired-task-fixture.js";
import { verifyLocalAppService } from "./extension-native-app-fixture.js";
import type { PairedClient } from "./connect-clients.js";

const MOUNTED_CHAIN_ENABLED = nonBlankEnvironment("JOKO_BROWSER_EXECUTABLE") !== undefined
  && nonBlankEnvironment("JOKO_MOUNTED_WEB_DIR") !== undefined;
const mountedIt = MOUNTED_CHAIN_ENABLED ? it : it.skip;
// This additional chain owns live processes on a paired machine. Use only
// hosts with exact argv and executable inspection for stopPeerBroker.
const mountedPeerIt = process.platform === "linux" || process.platform === "win32" ? mountedIt : it.skip;
const screenIt = nonBlankEnvironment("JOKO_BROWSER_EXECUTABLE") ? it : it.skip;

describe("mounted Extension Library main-view bridge", () => {
  let fixture: ExtensionLibrarySystemFixture | undefined;
  let browser: Browser | undefined;

  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    await fixture?.close();
    fixture = undefined;
  });

  const mountPlugin = async (targetCase: "views" | "pages" | "composer" | "review" | "visibility" | "appearance") => {
    fixture = await ExtensionLibrarySystemFixture.start({ hostUi: true, ...(targetCase === "appearance" && { hostAppearance: "fonts" }),
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      externalBrowserExecutable: requiredEnvironment("JOKO_BROWSER_EXECUTABLE") });
    const owner = await fixture.pair("Plugin control owner");
    const installed = await installLibraryExtension(fixture, owner);
    const { extensionId } = installed;
    const mutate = async (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) => {
      const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
      expect(operation.state).toBe(OperationState.SUCCEEDED);
    };
    const getExtension = async () => (await owner.clients.extension.getExtension({ extensionId })).extension!;
    const target = (await owner.clients.target.listTargets({})).targets.find(item => item.backendId === "pi");
    if (!target) throw new Error("Missing the Pi workspace for the mounted task.");
    const providerId = "host-ui-fixture", modelId = "idle-model";
    await mutate({ case: "upsertProvider", value: { provider: {
      providerId, displayName: "Host UI fixture", enabled: true, kind: ProviderKind.CUSTOM_ENDPOINT, version: { revision: { value: 0n } },
      runtimes: [{ backendId: "pi", endpoint: fixture.baseUrl, keyless: true, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS,
        models: [{ modelId, displayName: "Idle model", inputModalities: [ModelInputModality.TEXT], contextWindowTokens: 32_000n, maximumOutputTokens: 4096n }] }]
    } } });
    const original = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId: target.targetId, providerId, modelId, displayName: "Original plugin task"
    }));
    const completed = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: original.operationId })).operation,
      operation => operation?.state === OperationState.SUCCEEDED, "original plugin task");
    if (!completed) throw new Error("Original task was not created.");
    const sessionId = sessionIdFrom(completed);
    const request = { extensionId, sessionId, placement: { case: "contributionId" as const, value: "task-inspection" } };
    let binding = await getExtension();
    expect(binding.hostUi).toBeUndefined();
    await expect(owner.clients.extension.openExtensionHostUi({ ...request, expectedRevision: binding.revision }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await mutate({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: binding.revision } });
    binding = await getExtension();
    const attemptId = binding.setup?.attemptId;
    if (!attemptId) throw new Error("The original plugin setup attempt was not created.");
    if (targetCase === "review") {
      await mutate({ case: "completeExtensionSetup", value: { extensionId, expectedRevision: binding.revision, attemptId } });
      const first = await getExtension();
      expect(first.hostUi).toBeUndefined();
      expect(first.hostUiPromptDeferred).toBe(false);
      const generation = async () => (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
      const beforeActivation = await generation();
      browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1260, height: 860 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(12_000);
      const route = "#/tasks/" + encodeURIComponent(sessionId);
      await pairLibraryBrowser(page, fixture, route);
      const review = page.getByRole("button", { name: "Enable controls", exact: true });
      const confirmation = page.getByRole("alertdialog", { name: first.name + " · Enable controls", exact: true });
      const control = page.locator(".composer").getByRole("button", { name: "Inspect this task", exact: true });
      const openReview = async () => {
        await page.locator(".session-header").getByRole("button", { name: "Original plugin task", exact: true }).waitFor();
        await page.locator(".composer .composer-rich-editor__content[contenteditable=true]").waitFor();
        expect(page.url()).toBe(fixture!.baseUrl + "/" + route);
        await review.click();
        await confirmation.waitFor();
        expect(await review.evaluate(button => button.closest("main")?.dataset.inputSessionGeneration)).toBe(String(await generation()));
      };
      await openReview();
      expect(await confirmation.getByRole("button", { name: "Cancel" }).evaluate(element => document.activeElement === element)).toBe(true);
      const live = await generation();
      expect(live).toBeGreaterThan(beforeActivation);
      await expect(owner.clients.extension.listExtensions({ sessionId, installed: true, expectedSessionGeneration: beforeActivation }))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(owner.clients.extension.listExtensions({ expectedSessionGeneration: live }))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
      const current = await owner.clients.extension.listExtensions({ sessionId, installed: true, expectedSessionGeneration: live });
      expect(current.extensions.find(item => item.extensionId === extensionId)?.revision).toEqual(first.revision);
      expect(await confirmation.isVisible()).toBe(true);
      await page.goto(fixture.baseUrl + "/#/settings/tools");
      await confirmation.waitFor({ state: "detached" });
      expect((await getExtension()).revision).toEqual(first.revision);
      await page.goto(fixture.baseUrl + "/" + route);
      await openReview();
      await confirmation.getByRole("button", { name: "Confirm", exact: true }).click();
      await control.waitFor();
      const approved = await getExtension();
      expect(approved.setup?.attemptId).toBe(attemptId);
      expect(approved.hostUi?.contextEnabled).toBe(false);
      expect(approved.hostUi?.contributions.some(control => control.position === "message.selection")).toBe(false);
      expect(approved.hostUi?.composerPet).toBeUndefined();
      expect(approved.hostUi?.contributions.map(control => control.contributionId)).toContain("task-inspection");
      expect(approved.hostUi?.contributions.some(control => ["suggest", "convert"].includes(control.contributionId))).toBe(false);
      const other = (entry: ExtensionCatalogEntry) => entry.permissions.filter(item => item.permissionId !== EXTENSION_HOST_UI_PERMISSION);
      expect(other(approved)).toEqual(other(first));
      await control.click();
      const task = page.locator(".composer").frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => task.textContent(), text => text === sessionId, "the current task after enabling only plugin controls");
      expect(await task.evaluate(() => "draft" in Reflect.get(window, "joko").taskContext)).toBe(false);
      expect(await task.evaluate(() => "visibility" in Reflect.get(window, "jokoView"))).toBe(false);
      expect(await task.evaluate(() => "appearance" in Reflect.get(window, "jokoView"))).toBe(false);
      await mutate({ case: "reviewExtensionHostUi", value: { extensionId, expectedRevision: approved.revision, attemptId,
        decision: { case: "enabled", value: false } } });
      await control.waitFor({ state: "detached" });
      await task.waitFor({ state: "detached" });
      const withdrawn = await getExtension();
      expect(withdrawn.hostUi).toBeUndefined();
      expect(withdrawn.hostUiPromptDeferred).toBe(true);
      expect(other(withdrawn)).toEqual(other(first));
      expect(await review.count()).toBe(0);
      await expect(owner.clients.extension.openExtensionHostUi({ ...request, expectedRevision: withdrawn.revision }))
        .rejects.toMatchObject({ code: Code.PermissionDenied });
      return;
    }
    for (const fieldId of [EXTENSION_HOST_UI_PERMISSION, EXTENSION_HOST_UI_CONTEXT_PERMISSION, EXTENSION_COMPOSER_DRAFT_PERMISSION,
      ...(targetCase === "appearance" ? [extensionAppearancePermission("uiFont")] : []),
      EXTENSION_HOST_UI_VISIBILITY_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_PET_PERMISSION]) {
      await mutate({ case: "submitExtensionSetupInteraction", value: {
        extensionId, expectedRevision: binding.revision, attemptId, fieldId, value: { case: "confirmed", value: true }
      } });
      binding = await getExtension();
    }
    await mutate({ case: "completeExtensionSetup", value: { extensionId, expectedRevision: binding.revision, attemptId } });
    binding = await getExtension();
    const currentRequest = { ...request, expectedRevision: binding.revision };
    expect(binding.hostUi?.contributions.map(item => item.contributionId))
      .toEqual(["task-inspection", "connected", "task-menu-page", "settings-page", "sidebar-page", "options-list", "priority",
        "suggest", "convert", "directory", "task-title", "selected-view", "selected-tool", "selected-user", "answer"]);
    expect(binding.hostUi?.contextEnabled).toBe(true);
    expect(binding.hostUi?.hasSettings).toBe(true);
    expect(binding.hostUi?.supportsTaskPages).toBe(true);
    expect(binding.hostUi?.contributions.at(-1)?.matchRoles).toEqual(["assistant"]);
    await expect(owner.clients.extension.openExtensionHostUi({ ...currentRequest, sessionId: "unknown-task" }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(owner.clients.extension.openExtensionHostUi({
      ...currentRequest, placement: { case: "contributionId", value: "connected" }
    })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const commandRequest = { ...currentRequest, placement: { case: "commandId" as const, value: "inspect-current-task" } };
    const liveGeneration = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const action = { extensionId, sessionId, expectedRevision: binding.revision, expectedSessionGeneration: liveGeneration };
    const selection = { ...action, placement: { case: "contributionId" as const, value: "selected-view" } };
    await expect(owner.clients.extension.openExtensionHostUi(selection)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(owner.clients.extension.openExtensionHostUi({ ...selection, expectedSessionGeneration: liveGeneration + 1n, selectedText: "test" }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(owner.clients.extension.openExtensionHostUi({ ...currentRequest, selectedText: "test" }))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(owner.clients.extension.openExtensionHostUi({ ...selection, selectedText: "test",
      placement: { case: "contributionId", value: "selected-user" } })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const dynamic = { ...action, contributionId: "options-list" };
    await expect(fixture.anonymous.extension.listExtensionHostUiItems(dynamic)).rejects.toMatchObject({ code: Code.Unauthenticated });
    const initial = await owner.clients.extension.listExtensionHostUiItems(dynamic);
    expect(initial.items.map(item => [item.value, item.disabled])).toEqual([["two", false], ["locked", true]]);
    const invoke = { ...action, placement: { case: "contributionId" as const, value: "options-list" }, selectionToken: initial.selectionToken };
    for (const value of ["locked", "hidden", "forged"]) await expect(owner.clients.extension.invokeExtensionHostUi({ ...invoke, value }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(owner.clients.extension.invokeExtensionHostUi({ ...invoke, value: "two", expectedSessionGeneration: liveGeneration + 1n }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(owner.clients.extension.openExtensionHostUi(commandRequest)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(owner.clients.extension.openExtensionHostUi({ ...commandRequest, expectedSessionGeneration: liveGeneration + 1n }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });

    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 390, height: 768 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(12_000);
    await pairLibraryBrowser(page, fixture, `#/tasks/${encodeURIComponent(sessionId)}`);
    const composer = page.locator(".composer");
    const control = composer.getByRole("button", { name: "Inspect this task" });
    await control.waitFor();
    await closeCompactNavigationDrawer(page);
    const details = page.locator(".inspector-dock-layout").getByRole("button", { name: "Close details", exact: true }).first();
    if (await details.isVisible()) await details.click();
    const approveTool = async (fromComposer = true) => {
      const approval = await waitFor(async () => (await owner.clients.interaction.listInteractions({ sessionId })).interactions
        .find(item => item.state === InteractionState.PENDING && item.request.case === "permission"),
      item => !!item, "permission for the original plugin action");
      if (approval?.request.case !== "permission") throw new Error("Missing the plugin tool approval.");
      expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
      if (fromComposer) {
        const waiting = page.locator(".session-composer-layer[hidden][inert] .composer");
        await waiting.waitFor({ state: "attached" });
        expect(await waiting.evaluate(element => element.contains(element.ownerDocument.activeElement))).toBe(false);
      }
      await page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" }).click();
      const resolved = await waitFor(() => owner.clients.interaction.getInteraction({ interactionId: approval.interactionId }),
        result => result.interaction?.state === InteractionState.RESOLVED, "the current plugin tool approval");
      expect(resolved.interaction?.resolution?.decision).toMatchObject({ case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE } });
    };
    if (targetCase === "composer") {
      for (const id of ["suggest", "convert"]) await expect(owner.clients.extension.invokeExtensionHostUi({
        ...action, placement: { case: "contributionId", value: id }
      })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const editor = composer.locator(".composer-rich-editor__content[contenteditable=true]");
      await editor.click();
      await page.keyboard.insertText("/preview");
      await approveTool();
      await composer.getByText("Preview plugin note", { exact: true }).click();
      await waitFor(() => editor.textContent(), text => text === "Note selected", "an approved completion in the original draft");
      await composer.evaluate(element => {
        const transfer = new DataTransfer(), bytes = new Uint8Array(270000);
        bytes[0] = 41;
        bytes[269999] = 42;
        transfer.items.add(new File([bytes], "Input.NOTES", { type: "application/octet-stream" }));
        element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
      });
      await approveTool();
      await waitFor(() => editor.textContent(), text => text === "Note selected Note processed", "processed plugin text in the original draft");
      await composer.getByText("Processed.txt", { exact: true }).waitFor();
      expect(await composer.getByText("Input.NOTES", { exact: true }).count()).toBe(0);
      return;
    }
    await composer.getByRole("button", { name: "Set option two" }).waitFor();
    expect(await composer.getByRole("button", { name: "Hidden choice" }).count()).toBe(0);
    expect(await composer.getByRole("button", { name: "Locked choice" }).isDisabled()).toBe(true);
    await composer.getByRole("button", { name: "Set option two" }).click();
    await approveTool();
    await composer.getByRole("button", { name: "Option two selected" }).waitFor();
    const pages = () => owner.clients.extension.listExtensionTaskPages({});
    await expect(fixture.anonymous.extension.listExtensionTaskPages({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    const dashboard = (await pages()).pages.find(item => item.title === "Plugin dashboard")!;
    expect(dashboard).toMatchObject({ unread: true, phase: "completed", extensionId, preview: "One update" });
    await expect(owner.clients.extension.openExtensionHostUi({ ...currentRequest, placement: { case: "pageId", value: dashboard.pageId } }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(owner.clients.extension.invokeExtensionHostUi({ ...invoke, value: "two" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    // Opening the original task activates the newly approved plugin catalog once.
    // Pin that generation for the remaining controls, including settings reads.
    const activated = (await owner.clients.session.getSession({ sessionId })).session!;
    const expectedSessionGeneration = activated.nativeBinding!.runtimeGeneration;
    expect(expectedSessionGeneration).toBe(liveGeneration + 1n);
    await expect(owner.clients.extension.listExtensionHostUiItems(dynamic)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(owner.clients.extension.invokeExtensionHostUi({ ...invoke, value: "two", expectedSessionGeneration }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const list = () => owner.clients.extension.listExtensionHostUiItems({ ...dynamic, expectedSessionGeneration });
    if (targetCase === "views") {
      await composer.getByRole("combobox", { name: "Plugin priority" }).selectOption("high");
      await approveTool();
      await waitFor(async () => (await list()).items[0]?.title, title => title === "High priority", "approved option and fixed arguments");
    }
    await control.click();
    const task = composer.frameLocator("iframe[title='Task controls']").locator("#original-task");
    await waitFor(() => task.textContent(), text => text === sessionId, "scoped task context in the installed plugin page");
    expect(await task.evaluate(() => "presentation" in Reflect.get(window, "joko").taskContext)).toBe(false);
    if (targetCase === "appearance") {
      const appearance = (request: Record<string, unknown> = {}) => task.evaluate((_, input) =>
        Reflect.get(window, "jokoView").appearance(input), request);
      const size = () => page.evaluate(() => getComputedStyle(document.body).getPropertyValue("--app-ui-font-size").trim());
      const initial = await appearance();
      expect(initial.ok).toBe(true);
      expect(initial.result.values).toEqual({ uiFont: { family: "", size: 14 } });
      expect(await appearance({ patch: { uiFont: { size: 21 }, codeFont: { size: 19 } } }))
        .toEqual({ ok: false, errorCode: "FIELD_NOT_DECLARED" });
      expect(await size()).toBe("14px");
      const changed = await appearance({ patch: { uiFont: { size: 16 } }, ifRevision: initial.result.revision });
      expect(changed).toMatchObject({ ok: true, result: { values: { uiFont: { size: 16 } } } });
      await waitFor(size, value => value === "16px", "approved font on the host document");
      expect(await appearance({ reset: ["uiFont"], ifRevision: initial.result.revision }))
        .toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
      expect(await size()).toBe("16px");
      expect(await appearance({ reset: ["uiFont"], ifRevision: changed.result.revision })).toMatchObject({ ok: true });
      await waitFor(size, value => value === "14px", "restored font on the host document");
      return;
    }
    if (targetCase === "visibility") {
      const visibility = (input: Record<string, unknown> = {}) => task.evaluate((_, request) =>
        Reflect.get(window, "jokoView").visibility(request), input);
      const reset = page.getByRole("button", { name: "Restore hidden controls" });
      const header = page.locator(".session-header").first();
      const original = await visibility();
      expect(original).toMatchObject({ ok: true, result: { visible: true, regions: {
        workspace: true, header: true, sidebar: true, messages: true, composer: true, tools: true, windowControls: true
      } } });
      expect(await visibility({ regions: { header: false, other: true } })).toMatchObject({ ok: false, errorCode: "INVALID_REQUEST" });
      expect(await visibility({ visible: false })).toMatchObject({ ok: false, errorCode: "UNAVAILABLE" });
      await header.waitFor();
      expect(await visibility({ regions: { header: false, sidebar: false, messages: false, tools: false } }))
        .toMatchObject({ ok: true, result: { regions: { header: false, messages: false, composer: true } } });
      await header.waitFor({ state: "hidden" });
      expect(await page.locator(".timeline-shell:visible, .sidebar:visible").count()).toBe(0);
      expect(await control.isVisible()).toBe(true);
      expect(await visibility({ regions: { workspace: false, composer: false, windowControls: false } }))
        .toMatchObject({ ok: true, result: { regions: { header: false, composer: false, workspace: false } } });
      await control.waitFor({ state: "hidden" });
      await reset.click();
      await control.waitFor();
      await header.waitFor();
      expect(await visibility()).toEqual(original);
      expect(await visibility({ regions: { header: false } })).toMatchObject({ ok: true });
      await header.waitFor({ state: "hidden" });
      await mutate({ case: "setExtensionEnabled", value: { extensionId, expectedRevision: binding.revision, enabled: false } });
      await control.waitFor({ state: "detached" });
      await header.waitFor();
      await reset.waitFor({ state: "detached" });
      return;
    }
    await page.locator("[data-position='statusbar.trailing']").getByText("Plugin connected", { exact: true }).waitFor();
    const companion = composer.getByRole("button", { name: "Test companion" });
    const commandView = page.getByRole("dialog", { name: "Inspect task from command palette", exact: true });
    const commandTask = commandView.frameLocator("iframe[title='Task controls']").locator("#original-task");
    if (targetCase === "views") {
      const draft = (input: Record<string, unknown>) => task.evaluate(async (_, request) => {
        const context = Reflect.get(window, "joko").taskContext;
        return await context.draft(request).catch((error: Error) => ({ error: error.message }));
      }, input);
      const editor = composer.locator(".composer-rich-editor__content[contenteditable=true]");
      const starting = await draft({ mode: "read" });
      expect(starting).toMatchObject({ nextOffset: null, revision: expect.any(String) });
      const events = await task.evaluate(async () => {
        const context = Reflect.get(window, "joko").taskContext;
        const seen: { revision: string }[] = [];
        return await new Promise<typeof seen>((resolve, reject) => {
          const stop = context.watchDraft((event: { revision: string }) => {
            seen.push(event);
            if (seen.length === 1) {
              context.draft({ mode: "replace", revision: event.revision, text: "Draft only" }).catch(reject);
            } else { stop(); resolve(seen); }
          }, reject);
        });
      });
      expect(events[0]).toEqual({ revision: starting.revision, selection: null });
      expect(events[1]).toEqual({ revision: expect.any(String), selection: null });
      expect(events[1]!.revision).not.toBe(starting.revision);
      await waitFor(() => editor.textContent(), value => value === "Draft only", "approved edit in original composer");
      expect(await draft({ mode: "replace", revision: starting.revision, text: "Stale" })).toEqual({ error: "draft_changed" });
      await editor.focus();
      await editor.press("ControlOrMeta+a");
      const selected = await draft({ mode: "read" });
      expect(JSON.parse(selected.chunk).content[0].content[0].text).toBe("Draft only");
      await draft({ mode: "replace-selection", text: "Original", revision: selected.revision });
      await waitFor(() => editor.textContent(), value => value === "Original", "only the selected draft text was replaced");
      await draft({ mode: "append", document: { type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: "Second" }] }
      ] } });
      await waitFor(() => editor.textContent(), value => value === "OriginalSecond", "structured append without sending");
      await companion.focus();
      await companion.press("Enter");
      await page.getByRole("dialog", { name: "Test companion" }).getByRole("button", { name: "Wave" }).click();
      const pet = composer.frameLocator("iframe[title='Test companion']");
      await waitFor(() => pet.locator("#pet-event").textContent(), text => text === "wave", "declared companion menu action");
      expect(await pet.locator("#pet-event").evaluate(() => "joko" in window)).toBe(false);
      await control.focus();
      await page.keyboard.press("Control+Shift+P");
      const palette = page.getByRole("dialog", { name: "Commands", exact: true });
      const search = palette.getByRole("combobox");
      await search.fill("Confirm plugin task");
      await palette.getByRole("option", { name: /Confirm plugin task/u }).waitFor();
      await search.press("Enter");
      await approveTool(false);
      await waitFor(async () => (await list()).items[0]?.title, title => title === "Task confirmed", "tool command on the focused original task");
      await control.focus();
      await page.keyboard.press("Control+Shift+P");
      await search.fill("Inspect task from command palette");
      await palette.getByRole("option", { name: /Inspect task from command palette/u }).waitFor();
      await search.press("Enter");
      await waitFor(() => commandTask.textContent(), text => text === sessionId, "scoped command in the original plugin page");
      const readBack = await commandTask.evaluate(async () => Reflect.get(window, "joko").taskContext.draft({ mode: "read" }));
      expect(JSON.parse(readBack.chunk).content.map((p: { content: { text: string }[] }) => p.content[0]?.text)).toEqual(["Original", "Second"]);
      await commandView.getByRole("button", { name: "Close", exact: true }).click();
      const sessionMenu = page.locator("details.session-header-menu");
      await sessionMenu.locator('summary[aria-label="Actions for Original plugin task"]').click();
      await sessionMenu.getByRole("menuitem", { name: "Inspect this task from its menu", exact: true }).click();
      const menuView = page.getByRole("dialog", { name: "Inspect this task from its menu", exact: true });
      const menuTask = menuView.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => menuTask.textContent(), text => text === sessionId, "scoped page from the task menu");
      await menuView.getByRole("button", { name: "Close", exact: true }).click();

    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-position="window.titlebar"]').getByRole("button", { name: "Task controls" }).waitFor();
    const workspace = page.locator(".breadcrumbs details");
    await workspace.locator("summary").click();
    await workspace.getByRole("menuitem", { name: "Inspect this folder" }).click();
    const directoryView = page.getByRole("dialog", { name: "Inspect this folder", exact: true });
    const directoryTask = directoryView.frameLocator("iframe[title='Task controls']").locator("#original-task");
    await waitFor(() => directoryTask.textContent(), text => text === "directory:" + fixture!.workspaceDirectory, "selected original directory");
    await directoryView.getByRole("button", { name: "Close", exact: true }).click();
    const sidebarSlot = page.locator('[data-position="sidebar.section"]');
    if (targetCase === "pages") {
      await page.goto(fixture.baseUrl + "/#/settings/tools");
      const panel = page.locator(".extension-host-settings");
      await panel.locator("summary").click();
      const labels = panel.getByRole("checkbox", { name: "Show labels" });
      expect(await labels.isChecked()).toBe(false);
      await labels.check();
      const scale = panel.getByRole("spinbutton", { name: "Label scale" });
      await scale.fill("5");
      const save = panel.getByRole("button", { name: "Save", exact: true });
      expect(await save.isEnabled()).toBe(false);
      await scale.fill("1.5");
      await panel.getByRole("textbox", { name: "Label prefix" }).fill("Private option");
      await panel.getByRole("combobox", { name: "Label placement" }).selectOption({ label: "After" });
      await save.click();
      await panel.getByText("Plugin settings saved.", { exact: true }).waitFor();
      expect((await list()).items.find(item => item.value === "locked")?.title).toBe("Private option");
      const settingsSlot = page.locator('[data-position="settings.section"]');
      await settingsSlot.getByRole("button", { name: "Open package settings" }).click();
      const settingsPage = settingsSlot.frameLocator("iframe[title='Package settings']").locator("#package-settings");
      await waitFor(() => settingsPage.textContent(), text => text === "Approved package settings", "declared page inside Settings");
      expect(await settingsPage.evaluate(() => "joko" in window)).toBe(false);
      const call = (command: Record<string, unknown>) => settingsPage.evaluate(async (_, input) => {
        const sdk = (window as Window & { jokoView?: { settings(command: unknown): Promise<{
          ok: boolean; result?: { revision: string; value: Record<string, unknown> };
        }> } }).jokoView!;
        return sdk.settings(input);
      }, command);
      const opened = await call({ operation: "get" });
      expect(opened.result?.value).toEqual({ labels: true, scale: 1.5, prefix: "Private option", placement: "after" });
      const revision = opened.result!.revision;
      expect(await call({ operation: "update", revision, patch: { secret: true } })).toMatchObject({ ok: false });
      expect(await call({ operation: "get", extensionId: "another" })).toMatchObject({ ok: false });
      const changed = await call({ operation: "update", revision, patch: { labels: false } });
      expect(changed.result?.value).toMatchObject({ labels: false, scale: 1.5 });
      expect(await call({ operation: "reset", revision })).toMatchObject({ ok: false });
      await panel.getByRole("button", { name: "Refresh", exact: true }).click();
      await waitFor(() => labels.isChecked(), checked => !checked, "the current plugin setting after a view edit");
      await panel.getByRole("button", { name: "Restore defaults", exact: true }).click();
      await waitFor(() => scale.inputValue(), value => value === "1", "reset registered fields");
      expect((await call({ operation: "get" })).result?.value).toEqual({ labels: false, scale: 1, prefix: "", placement: "before" });
      await page.goto(fixture.baseUrl + "/#/tasks/" + sessionId);
      await page.locator(".session-header").getByRole("button", { name: "Original plugin task", exact: true }).waitFor();
      const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true }).first();
      if (await openNavigation.isVisible()) await openNavigation.click();
      const pageList = page.locator(".extension-task-pages");
      await pageList.getByTitle("Open dashboard").click();
      const dashboardView = page.getByRole("dialog", { name: "Plugin dashboard", exact: true });
      const dashboardId = dashboardView.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => dashboardId.textContent(), text => text === dashboard.pageId, "isolated plugin page identity");
      await waitFor(async () => (await pages()).pages.find(item => item.pageId === dashboard.pageId), item => item?.unread === false, "read plugin page");
      await dashboardView.getByRole("button", { name: "Close", exact: true }).click();
      await expect(owner.clients.extension.updateExtensionTaskPage({ extensionId, pageId: dashboard.pageId, expectedExtensionRevision: dashboard.extensionRevision,
        expectedPageRevision: dashboard.pageRevision, change: { case: "archived", value: true } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await pageList.getByRole("button", { name: "Archive task", exact: true }).count()).toBe(0);
      await pageList.getByRole("button", { name: "Archive page", exact: true }).click();
      await waitFor(async () => (await pages()).pages.find(item => item.pageId === dashboard.pageId),
        item => item?.archived === true, "the archived plugin page on its original installation");
      expect((await owner.clients.session.getSession({ sessionId })).session?.archived).toBe(false);
      await pageList.getByRole("button", { name: "Archived pages" }).click();
      await pageList.getByRole("button", { name: "Restore page", exact: true }).click();
      await waitFor(async () => (await pages()).pages.find(item => item.pageId === dashboard.pageId),
        item => item?.archived === false, "the restored plugin page on its original installation");
      expect((await owner.clients.session.getSession({ sessionId })).session?.archived).toBe(false);
      await pageList.getByTitle("Open dashboard").waitFor();
      await sidebarSlot.getByRole("button", { name: "Open package section" }).click();
      await sidebarSlot.frameLocator("iframe[title='Package settings']").getByText("Approved package settings", { exact: true }).waitFor();
      await control.click();
      await waitFor(() => task.textContent(), text => text === sessionId, "original composer control after remount");
    }
    await control.focus();
    await page.keyboard.press("Control+Shift+Y");
    await waitFor(() => commandTask.textContent(), text => text === sessionId, "conflict-free plugin shortcut");
    await mutate({ case: "setExtensionEnabled", value: { extensionId, expectedRevision: binding.revision, enabled: false } });
    await control.waitFor({ state: "detached" });
    await companion.waitFor({ state: "detached" });
    await task.waitFor({ state: "detached" });
    await commandView.waitFor({ state: "hidden" });
    await sidebarSlot.waitFor({ state: "detached" });
    expect(page.url()).toContain(`#/tasks/${sessionId}`);
    await expect(owner.clients.extension.openExtensionHostUi({ ...currentRequest, expectedRevision: (await getExtension()).revision }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
  };

  mountedIt("mounts approved host views with independently authorized appearance changes and resets",
    () => mountPlugin("appearance"), 60_000);
  mountedIt("mounts approved host views with reversible workspace visibility and restores hidden regions after disable",
    () => mountPlugin("visibility"), 60_000);
  mountedIt("mounts approved host views and the companion in the original task and retires them after disable",
    () => mountPlugin("views"), 60_000);
  mountedIt("mounts approved host views for independent task pages across settings, archive, restoration and revocation",
    () => mountPlugin("pages"), 60_000);
  mountedIt("mounts approved host views only after a current task controls decision and retires them on independent withdrawal",
    () => mountPlugin("review"), 60_000);
  mountedIt("mounts approved host views for task-bound completions and multi-part input and output attachments",
    () => mountPlugin("composer"), 60_000);

  mountedIt("delivers an installed plugin form only to the original foreground Desktop document", async () => {
    fixture = await ExtensionLibrarySystemFixture.start({ desktopForms: true, webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")) });
    const manager = await fixture.pair("Plugin form owner");
    const extension = await installLibraryExtension(fixture, manager);
    expect(extension.permissions).toContainEqual(expect.objectContaining({ permissionId: "extension-form", granted: true }));
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US" });
    await pairLibraryBrowser(page, fixture, `#/extensions/${encodeURIComponent(extension.extensionId)}`);
    const frame = page.frameLocator("iframe.extension-main-view-page__frame").locator("#bridge-result");
    await frame.waitFor({ timeout: 20_000 });
    const ask = () => frame.evaluate(() => (window as unknown as { jokoView: { form(spec: unknown): Promise<unknown> } }).jokoView.form({
      title: "Review settings", fields: [{ type: "choice", key: "mode", label: "Mode", options: [{ value: "basic", label: "Basic" }, { value: "more", label: "More" }] }],
      values: { mode: "invalid" }, extensionName: "Injected identity"
    }));
    const hostKey = randomBytes(32).toString("base64url");
    const native = fixture.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Form Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey: hostKey });
    fixture.application.connections.confirmTrustedDesktopConnection(native.connection.id, native.authKey);
    const api = createE2eClients(fixture.baseUrl, native.authKey, 40_000).extension;
    const stop = new AbortController(), stopNext = new AbortController();
    const headers = { [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };
    const request = { documentId: randomUUID() };
    await expect(api.watchDesktopExtensionForms(request)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: Code.Unauthenticated });
    const watch = api.watchDesktopExtensionForms(request, { headers, signal: stop.signal })[Symbol.asyncIterator]();
    try {
      expect((await watch.next()).value?.requestId).toBe("");
      const result = ask(), delivery = (await watch.next()).value;
      expect(delivery?.spec?.title).toBe("Review settings");
      expect(delivery?.extensionName).toBe(extension.name);
      expect(decodeExtensionFormValues(delivery!.spec!.values)).toEqual({ mode: "basic" });
      const reply = { ...request, requestId: delivery!.requestId, outcome: "submit", values: encodeExtensionFormValues({ mode: "more", undeclared: "discard" }) };
      const nextWindow = { documentId: randomUUID() };
      const nextWatch = api.watchDesktopExtensionForms(nextWindow, { headers, signal: stopNext.signal })[Symbol.asyncIterator]();
      expect((await nextWatch.next()).value?.requestId).toBe("");
      expect(await ask()).toEqual({ ok: false, errorCode: "BUSY" });
      await expect(manager.clients.extension.answerDesktopExtensionForm(reply)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await api.answerDesktopExtensionForm({ ...reply, ...nextWindow }, { headers })).resolved).toBe(false);
      expect((await api.answerDesktopExtensionForm(reply, { headers })).resolved).toBe(true);
      expect(await result).toEqual({ ok: true, outcome: "submit", values: { mode: "more" } });
      const dismissal = (await watch.next()).value;
      expect(dismissal?.requestId).toBe(delivery!.requestId);
      expect(dismissal?.spec).toBeUndefined();
      stop.abort();
      expect((await api.answerDesktopExtensionForm(reply, { headers })).resolved).toBe(false);
      const abandoned = ask(); expect((await nextWatch.next()).value?.spec?.title).toBe("Review settings");
      stopNext.abort(); expect(await abandoned).toEqual({ ok: true, outcome: "cancel" });
    } finally { stop.abort(); stopNext.abort(); }

    const { surface } = await api.openExtensionMainView({ extensionId: extension.extensionId, expectedRevision: extension.revision });
    if (!surface) throw new Error("Missing Desktop plugin page.");
    const surfaceId = surface.surfaceId;
    try {
      await expect(api.getExtensionMainViewSurface({ surfaceId, windowHidden: true, interactionAgeMs: 200 }))
        .resolves.toMatchObject({ surface: { surfaceId }, windowHidden: true });
      await expect(api.getExtensionMainViewSurface({ surfaceId })).rejects.toMatchObject({ code: Code.NotFound });
      await expect(manager.clients.extension.getExtensionMainViewSurface({ surfaceId, windowHidden: false }))
        .rejects.toMatchObject({ code: Code.NotFound });
      await expect(api.getExtensionMainViewSurface({ surfaceId, windowHidden: false }))
        .resolves.toMatchObject({ surface: { surfaceId, endpoint: surface.endpoint }, windowHidden: false });
    } finally { await api.closeExtensionMainView({ surfaceId }); }
  }, 60_000);

  screenIt("starts the installed phone screen on a real Pi task and reopens it after the first turn", async () => {
    const computer = await provisionMobileComputer("android");
    try { await computer.verifyInitialScreen(); }
    finally { await computer.close(); }
  }, 120_000);

  screenIt("starts the installed phone screen after one original diagnostic attachment publishes the task shortcut", async () => {
    const computer = await provisionMobileComputer("android");
    const abort = new AbortController();
    let admit!: () => void;
    const paused = new Promise<void>(resolve => { admit = resolve; });
    let viewing: Promise<void> | undefined;
    try {
      const { clients, connectionId } = await computer.pairTestPhone();
      const offered = computer.inputs.availablePackage;
      const available = (await clients.extension.listExtensions({ query: offered })).extensions;
      expect(available).toMatchObject([{ name: offered, marketCategory: "Productivity", installed: false, owner: { kind: { case: "source" } } }]);
      expect((await clients.extension.listExtensions({ query: offered, installed: true })).extensions).toEqual([]);
      await computer.verifyMarket();
      const { sessions } = await clients.session.listSessions({});
      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0]!.sessionId, sessionGeneration = sessions[0]!.version!.generation;
      const probe = new AbortController();
      const observer = clients.taskActivity.watchTaskActivity({}, { signal: probe.signal })[Symbol.asyncIterator]();
      const generation = await observer.next().then(result => result.value?.state?.generation).finally(() => probe.abort());
      if (generation === undefined) throw new Error("Missing the paired computer's task activity generation.");
      let refresh!: () => void;
      let sentPrompt = false, waiting = false, refreshed = false;
      let originalView: AbortSignal | undefined;
      const activity: TaskActivityPort = {
        revoke: async () => { throw new Error("Viewing a phone request cannot revoke a device."); },
        archiveDrafts: {
          read: async () => sentPrompt ? [] : [sessionId],
          subscribe(handler) { refresh = handler; return () => {}; }
        },
        async *watch(ids, signal, archiveProtection) {
          if (sentPrompt && !archiveProtection?.ready) { waiting = true; await paused; }
          signal.throwIfAborted();
          for await (const response of clients.taskActivity.watchTaskActivity({ viewedSessionIds: [...ids], archiveProtection }, { signal })) {
            if (!response.state) throw new Error("Missing the original phone's task view.");
            if (archiveProtection?.ready && archiveProtection.draftSessionIds.includes(sessionId)) originalView = signal;
            if (archiveProtection?.ready && !archiveProtection.draftSessionIds.length) refreshed = true;
            yield response.state;
          }
        }
      };
      viewing = followTaskActivity(activity, [sessionId], generation, abort.signal, () => {});
      await waitFor(async () => !!originalView, Boolean, "the paired phone's original task and draft");
      await computer.arm();
      const sent = await submit(clients.operation, connectionId, sendInputMutation(sessionId, sessionGeneration, diagnosticsPrompt));
      expect(sent.state).toBe(OperationState.SUCCEEDED);
      await computer.verifyPrompt();
      // Hold the outbox refresh before it reaches the remote registry. The
      // phone must still be viewing the task when Pi asks for consent.
      sentPrompt = true;
      refresh();
      await waitFor(async () => waiting, Boolean, "the in-flight draft protection change");
      await computer.verifyRequest();
      const { request } = await clients.phoneDiagnostics.getPhoneDiagnosticRequest({ sessionId, sessionGeneration });
      expect(request).toMatchObject({ purpose: diagnosticsPurpose, sessionId, sessionGeneration, revision: 1n });
      expect(originalView?.aborted).toBe(false);
      expect(refreshed).toBe(false);
      admit();
      await waitFor(async () => refreshed && originalView?.aborted === true, Boolean, "the confirmed phone view without a draft");
      expect((await clients.phoneDiagnostics.getPhoneDiagnosticRequest({ sessionId, sessionGeneration })).request).toEqual(request);
      await computer.verifyRecording();
      const now = Date.now();
      const diagnosticsJson = encodeMobileDiagnosticJournal({ appVersion: "0.1.0", platform: "android" },
        [{ at: now - 1, name: "js.stall", fields: { elapsedMs: 1_234 } }], now);
      const receipt = await clients.phoneDiagnostics.resolvePhoneDiagnosticRequest({
        sessionId, sessionGeneration, requestId: request!.requestId, expectedRevision: request!.revision,
        decision: PhoneDiagnosticDecision.SHARE, diagnosticsJson
      });
      expect(receipt.queueItemId).toBeTruthy();
      expect(await computer.verifyShare()).toBe(createHash("sha256").update(diagnosticsJson).digest("hex"));
      const { screens } = await clients.extension.listExtensionLiveScreens({ sessionId });
      expect(screens).toHaveLength(1);
      const screen = screens[0]!;
      const { lease } = await clients.extension.openExtensionLiveScreen({
        sessionId, expectedSessionGeneration: sessionGeneration, extensionId: screen.extensionId,
        expectedRevision: screen.extensionRevision, screenId: screen.screenId, control: false
      });
      expect(lease).toMatchObject({ sessionId, control: false });
      try { await computer.verifyScreen("occupied"); }
      finally { expect((await clients.extension.closeExtensionLiveScreen({ leaseId: lease!.leaseId })).closed).toBe(true); }
      await computer.verifyScreen("released");
      computer.verifyShortcut("ready");
      const { groupId, groupRevision, revision } = computer.prepareGroupFavorite();
      expect(() => computer.verifyGroupFavorite("saved")).toThrow("paired group favorite");
      expect(() => computer.groupFavoriteCommitted("saved")).toThrow("paired group favorite");
      expect(computer.verifyGroupFavorite("cancelled")).toBe(revision);
      let expected = revision;
      for (const saved of [true, false]) {
        const phase = saved ? "saved" : "removed";
        expect(computer.groupFavoriteCommitted(phase)).toBe(false);
        const result = await submit(clients.operation, connectionId, create(OperationMutationSchema, {
          payload: { case: "updateModelFavorites", value: { expectedRevision: { value: expected },
            change: { case: "modelGroup", value: { groupId, expectedGroupRevision: { value: groupRevision }, saved } } } }
        }));
        expect(result.state).toBe(OperationState.SUCCEEDED);
        expect(computer.groupFavoriteCommitted(phase)).toBe(true);
        const committed = computer.verifyGroupFavorite(phase);
        expect(committed).toBeGreaterThan(expected);
        expect((await clients.settings.getSettings({})).settings?.modelFavorites?.revision?.value).toBe(committed);
        expected = committed;
      }
      const settings = (await clients.settings.getSettings({})).settings!;
      expect(settings.workerModelGroupsAvailable).toBe(true);
      expect(settings.collaboration?.defaultWorkerPermissionMode ?? "").toMatch(/^(ask)?$/u);
      expect(() => computer.verifyWorkerPreferences("remembered")).toThrow("Worker setup");
      computer.verifyWorkerPreferences("configured");
      computer.verifyWorkerPreferences("remembered");
      expect(() => computer.verifyWorkerPreferences("configured")).toThrow("Worker setup");
      const targetId = "workspace-real-pi", sourceRef = "refs/heads/mobile-topic";
      await computer.checkWorktree("prepare");
      await expect(computer.checkWorktree("switched")).rejects.toThrow("Unexpected original checkout");
      const { review } = await clients.worktree.reviewTargetBranchCheckout({ targetId, sourceRef });
      expect(review).toMatchObject({ destination: "mobile-topic", files: [], blocked: "" });
      const { operation: change } = await clients.worktree.applyTargetBranchCheckout({
        targetId, expectedRevision: review!.revision, operationId: randomUUID(),
        action: { case: "switchBranch", value: { sourceRef, strategy: TargetBranchCheckoutStrategy.CLEAN } }
      });
      expect(change).toMatchObject({ ok: true, previousBranch: "main" });
      await computer.checkWorktree("switched");
      const { operation: undo } = await clients.worktree.applyTargetBranchCheckout({
        targetId, expectedRevision: change!.review!.revision, operationId: randomUUID(),
        action: { case: "undoOperationId", value: change!.operationId }
      });
      expect(undo).toMatchObject({ ok: true, undoApplied: true });
      await computer.checkWorktree("restored");
      const defaultMode = async () => (await clients.worktree.probeTargetWorktree({ targetId })).checkoutDefault?.mode;
      expect(await defaultMode()).toBe(NewTaskCheckoutMode.IMMEDIATE);
      await expect(computer.checkWorktree("root-default")).rejects.toThrow("out of order");
      await computer.checkWorktree("child-default");
      expect(await defaultMode()).toBe(NewTaskCheckoutMode.ON_DEMAND);
      await computer.checkWorktree("root-default");
      expect(await defaultMode()).toBe(NewTaskCheckoutMode.MAIN);
      await computer.checkWorktree("child-override");
      const { sourcePreference } = await clients.worktree.probeTargetWorktree({ targetId });
      const { preference } = await clients.worktree.setTargetWorktreeSourcePreference({
        targetId, expectedRevision: sourcePreference!.revision, sourceRef
      });
      await computer.checkWorktree("source");
      await expect(computer.checkWorktree("synced")).rejects.toThrow("Unexpected tracking status");
      const { status } = await clients.worktree.getTargetWorktreeBranchStatus({ targetId, sourceRef });
      expect(status).toMatchObject({ branch: "mobile-topic", remote: "origin", remoteBranch: "phone-tip", ahead: 0, behind: 1 });
      const operationId = randomUUID();
      const sync = await clients.worktree.syncTargetWorktreeBranch({ targetId, sourceRef, expectedRevision: status!.revision, operationId });
      expect(sync.operation).toMatchObject({ operationId, pending: true });
      const updated = await waitFor(async () => (await clients.worktree.getWorktreeBranchSyncOperation({ operationId })).operation,
        receipt => !!receipt && !receipt.pending, "the selected phone branch sync", 35_000);
      expect(updated).toMatchObject({ operationId, updated: 1, unknown: false, status: { behind: 0, ahead: 0 } });
      await computer.checkWorktree("synced");
      await clients.worktree.setTargetWorktreeSourcePreference({ targetId, expectedRevision: preference!.revision });
      await computer.checkWorktree("reset");
      await expect(computer.checkTaskFiles("read")).rejects.toThrow("pending checkout");
      await computer.checkTaskFiles("prepare");
      await computer.checkTaskFiles("read");
      await expect(computer.checkTaskFiles("read")).rejects.toThrow("pending checkout");
      const original = await OrchestratorE2eFixture.start();
      try {
        const mobile = await original.pair("Diagnostic client", DeviceKind.MOBILE);
        const unrelated = await original.pair("Another client", DeviceKind.WEB);
        const labels = computer.prepareAutomationSwitch(original);
        expect(labels.original).toContain(original.baseUrl);
        expect(labels.paired).toContain(computer.inputs.origin);
        await clients.scheduler.listSchedules({});
        computer.verifyAutomationSwitch("paired");
        await unrelated.clients.scheduler.listSchedules({});
        expect(() => computer.verifyAutomationSwitch("original")).toThrow("Automation list owner");
        await mobile.clients.scheduler.listSchedules({});
        computer.verifyAutomationSwitch("original");
        expect(() => computer.verifyAutomationSwitch("returned")).toThrow("Automation list owner");
        await clients.scheduler.listSchedules({});
        computer.verifyAutomationSwitch("returned");
        computer.verifyAutomationSwitch("discarded");
        expect(() => computer.verifyAutomationSwitch("discarded")).toThrow("Missing paired Automation");
      } finally { await original.close(); }
    } finally { abort.abort(); admit(); await viewing; await computer.close(); }
  }, 120_000);

  mountedIt("streams an installed plugin screen to the original paired task and retires transferred screens", async () => {
    fixture = await ExtensionLibrarySystemFixture.start({
      liveScreens: true, externalBrowserExecutable: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"),
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR"))
    });
    const owner = await fixture.pair("Live screen owner"), other = await fixture.pair("Other connection");
    const installed = await installLibraryExtension(fixture, owner);
    const api = owner.clients.extension, extensionId = installed.extensionId;
    const mutate = async (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) => {
      const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
      expect(operation.state).toBe(OperationState.SUCCEEDED);
    };
    const target = (await owner.clients.target.listTargets({})).targets.find(item => item.backendId === "pi");
    if (!target) throw new Error("Missing the Pi workspace for the live-screen task.");
    const providerId = "live-screen-fixture", modelId = "idle-model";
    await mutate({ case: "upsertProvider", value: { provider: {
      providerId, displayName: "Live screen fixture", enabled: true, kind: ProviderKind.CUSTOM_ENDPOINT, version: { revision: { value: 0n } },
      runtimes: [{ backendId: "pi", endpoint: fixture.baseUrl, keyless: true, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS,
        models: [{ modelId, displayName: "Idle model", inputModalities: [ModelInputModality.TEXT], contextWindowTokens: 32_000n, maximumOutputTokens: 4096n }] }]
    } } });
    const task = async (displayName: string) => {
      const created = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        backendId: "pi", targetId: target.targetId, providerId, modelId, displayName
      }));
      const completed = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: created.operationId })).operation,
        operation => operation?.state === OperationState.SUCCEEDED, displayName);
      return sessionIdFrom(completed!);
    };
    const sessionId = await task("Original virtual phone task"), otherTaskId = await task("Another task");
    const session = (await owner.clients.session.getSession({ sessionId })).session;
    const expectedSessionGeneration = session?.nativeBinding?.runtimeGeneration;
    if (expectedSessionGeneration === undefined) throw new Error("Missing the task runtime generation.");
    expect((await api.listExtensionLiveScreens({ sessionId })).screens).toEqual([]);
    await expect(fixture.anonymous.extension.listExtensionLiveScreens({ sessionId })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const getExtension = async () => (await api.getExtension({ extensionId })).extension!;
    let binding = await getExtension();
    await mutate({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: binding.revision } });
    binding = await getExtension();
    const attemptId = binding.setup?.attemptId;
    if (!attemptId) throw new Error("Missing live-screen setup attempt.");
    await mutate({ case: "submitExtensionSetupInteraction", value: {
      extensionId, expectedRevision: binding.revision, attemptId, fieldId: EXTENSION_LIVE_SCREEN_PERMISSION, value: { case: "confirmed", value: true }
    } });
    binding = await getExtension();
    await mutate({ case: "completeExtensionSetup", value: { extensionId, expectedRevision: binding.revision, attemptId } });
    binding = await getExtension();
    const screens = await waitFor(async () => (await api.listExtensionLiveScreens({ sessionId })).screens,
      items => items.length > 0, "running plugin screen on the original task");
    expect(screens).toMatchObject([{ extensionId, screenId: "phone", name: "Virtual phone", platform: "android" }]);
    expect((await api.listExtensionLiveScreens({ sessionId: otherTaskId })).screens).toEqual([]);
    const request = { sessionId, extensionId, expectedRevision: binding.revision, screenId: "phone", expectedSessionGeneration };
    await expect(api.openExtensionLiveScreen({ ...request, expectedSessionGeneration: expectedSessionGeneration + 1n }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const watching = (leaseId: string, signal: AbortSignal) =>
      api.watchExtensionLiveScreen({ leaseId }, { signal, timeoutMs: 15_000 })[Symbol.asyncIterator]();
    const input = (leaseId: string, sequence: bigint, text = "transfer screen") =>
      api.sendExtensionLiveScreenInput({ leaseId, sequence, events: [{ event: { case: "text", value: text } }] });
    const view = (await api.openExtensionLiveScreen(request)).lease!;
    const viewStop = new AbortController();
    let firstFrame: Uint8Array;
    try {
      expect(view).toMatchObject({ sessionId, control: false, maxTouches: 2, keyboard: true });
      await expect(other.clients.extension.watchExtensionLiveScreen({ leaseId: view.leaseId })[Symbol.asyncIterator]().next())
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await other.clients.extension.closeExtensionLiveScreen({ leaseId: view.leaseId })).closed).toBe(false);
      const first = (await watching(view.leaseId, viewStop.signal).next()).value;
      expect(first).toMatchObject({ mediaType: "image/png", width: 32, height: 24 });
      firstFrame = first!.frame;
      expect(firstFrame.length).toBeGreaterThan(30);
      await expect(other.clients.extension.openExtensionLiveScreen(request)).rejects.toMatchObject({ code: Code.ResourceExhausted });
      await expect(input(view.leaseId, 1n)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect((await api.closeExtensionLiveScreen({ leaseId: view.leaseId })).closed).toBe(true);
    } finally { viewStop.abort(); }

    const revoked = (await other.clients.extension.openExtensionLiveScreen(request)).lease!;
    const revokedStop = new AbortController();
    try {
      const stream = other.clients.extension.watchExtensionLiveScreen({ leaseId: revoked.leaseId },
        { signal: revokedStop.signal, timeoutMs: 6_000 })[Symbol.asyncIterator]();
      expect((await stream.next()).value?.frame).toEqual(firstFrame);
      fixture.application.connections.revoke(other.connectionId);
      let outcome: IteratorResult<unknown> | undefined;
      try {
        outcome = await stream.next();
      } catch (error) {
        // Revocation can also close the paired transport while the stream is open.
        expect(error).toMatchObject({ code: Code.Aborted });
      }
      expect(outcome?.done ?? true).toBe(true);
      await expect(other.clients.extension.openExtensionLiveScreen(request)).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally { revokedStop.abort(); }

    const video = { fps: 60, quality: "hd" };
    await expect(api.openExtensionLiveScreen({ ...request, video: { ...video, fps: 100 } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(api.openExtensionLiveScreen({ ...request, video: { ...video, quality: "custom" } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const avc = (await api.openExtensionLiveScreen({ ...request, control: true, video })).lease!;
    const videoStop = new AbortController();
    try {
      expect(avc.video).toMatchObject(video);
      const stream = watching(avc.leaseId, videoStop.signal);
      const next = async () => {
        const frame = await stream.next();
        if (frame.done) throw new Error("AVC playback stopped.");
        return frame.value;
      };
      const press = (sequence: bigint, geometryRevision: number) => api.sendExtensionLiveScreenInput({
        leaseId: avc.leaseId, sequence, geometryRevision, events: [{ event: { case: "buttonId", value: "home" } }]
      });
      const key = await next();
      expect(key).toMatchObject({ mediaType: "image/jpeg", width: 32, height: 24, geometryRevision: 1 });
      await expect(press(1n, 0)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(press(1n, key.geometryRevision)).resolves.toMatchObject({ sequence: 1n });
      const delta = await next();
      expect(delta).toMatchObject({ mediaType: "image/jpeg", width: 32, height: 24, geometryRevision: 1 });
      expect(delta.frame).not.toEqual(key.frame);
      await press(2n, delta.geometryRevision);
      const rotated = await next();
      expect(rotated).toMatchObject({ mediaType: "image/jpeg", width: 24, height: 32, geometryRevision: 2 });
      const stale = press(3n, delta.geometryRevision);
      await expect(stale).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await stale.catch(error => rejectedScreenInputGeometry(error, avc.leaseId, 3n, delta.geometryRevision)))
        .toBe(rotated.geometryRevision);
      await expect(press(3n, rotated.geometryRevision)).resolves.toMatchObject({ sequence: 3n });
      expect((await api.closeExtensionLiveScreen({ leaseId: avc.leaseId })).closed).toBe(true);
    } finally { videoStop.abort(); }

    const saver = (await api.openExtensionLiveScreen({ ...request, video: { fps: 30, quality: "saver" } })).lease!;
    const saverStop = new AbortController();
    try {
      const frame = (await watching(saver.leaseId, saverStop.signal).next()).value;
      expect(frame).toMatchObject({ mediaType: "image/jpeg", width: 32, height: 24, geometryRevision: 1 });
      expect((await api.closeExtensionLiveScreen({ leaseId: saver.leaseId })).closed).toBe(true);
    } finally { saverStop.abort(); }

    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    await pairLibraryBrowser(page, fixture, `#/tasks/${encodeURIComponent(sessionId)}`);
    await page.locator(`main[data-input-session-id="${sessionId}"] .session-header`).waitFor();
    const entry = page.locator(".session-header").getByRole("button", { name: /^Open Virtual phone/ });
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "Virtual phone" }), canvas = dialog.locator("canvas");
    const pixels = () => canvas.evaluate(element => {
      const picture = element as HTMLCanvasElement;
      return { width: picture.width, height: picture.height, red: picture.getContext("2d")!.getImageData(0, 0, 1, 1).data[0]! };
    });
    const home = dialog.getByRole("button", { name: "Home", exact: true });
    const type = dialog.getByRole("textbox", { name: "Type on screen" });
    const control = dialog.getByRole("button", { name: "Control screen" });
    await control.waitFor();
    expect(await pixels()).toEqual({ width: 32, height: 24, red: 219 });
    expect(await home.count()).toBe(0);
    expect(await type.count()).toBe(0);
    await control.click();
    await home.click();
    await waitFor(pixels, pixel => pixel.red === 36, "plugin button updates the displayed frame");
    await dialog.getByLabel("Frame rate").selectOption("60");
    await home.waitFor();
    expect(await pixels()).toEqual({ width: 32, height: 24, red: 219 });
    await dialog.getByLabel("Quality").selectOption("hd");
    await home.waitFor();
    expect(await dialog.getByLabel("Frame rate").inputValue()).toBe("60");
    expect(await dialog.getByLabel("Quality").inputValue()).toBe("hd");
    expect((await pixels()).red).toBeGreaterThan(180);
    await type.fill("Plugin input");
    await dialog.getByRole("button", { name: "Send text" }).click();
    await waitFor(pixels, pixel => pixel.red < 70 && pixel.width === 32, "plugin text advances the AVC delta");
    await canvas.click();
    await waitFor(pixels, pixel => pixel.red > 180 && pixel.width === 24 && pixel.height === 32,
      "pointer input recovers a rotated key frame");
    await dialog.getByRole("button", { name: "Stop controlling" }).click();
    await control.waitFor();
    expect(await type.count()).toBe(0);
    expect(await home.count()).toBe(0);
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(otherTaskId)}`);
    await page.locator(`main[data-input-session-id="${otherTaskId}"] .session-header`).waitFor();
    expect(await dialog.count()).toBe(0);
    expect(await entry.count()).toBe(0);
    await page.close();

    const controlled = (await api.openExtensionLiveScreen({ ...request, control: true })).lease!;
    const controlStop = new AbortController();
    try {
      const watch = watching(controlled.leaseId, controlStop.signal);
      expect((await watch.next()).value?.frame).toEqual(firstFrame);
      await expect(input(controlled.leaseId, 2n)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(api.sendExtensionLiveScreenInput({ leaseId: controlled.leaseId, sequence: 1n,
        events: [{ event: { case: "buttonId", value: "home" } }] })).resolves.toMatchObject({ sequence: 1n });
      let changedFrame: Uint8Array | undefined;
      for (let frameNumber = 0; frameNumber < 12; frameNumber += 1) {
        const next = await watch.next();
        if (next.done) throw new Error("The control stream closed before displaying the applied input.");
        if (!Buffer.from(next.value.frame).equals(firstFrame)) {
          changedFrame = next.value.frame;
          break;
        }
      }
      expect(changedFrame).toBeDefined();
      await expect(input(controlled.leaseId, 1n)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(input(controlled.leaseId, 2n)).resolves.toMatchObject({ sequence: 2n });
      await expect(input(controlled.leaseId, 3n)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await api.listExtensionLiveScreens({ sessionId })).screens).toEqual([]);
      await expect(api.openExtensionLiveScreen({ ...request, screenId: "stopped" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    } finally { controlStop.abort(); }
  }, 60_000);

  async function installPiHostViews(pi: RealPiSystemFixture, reading = false, liveStatus: boolean | "remote" = false) {
    const owner = await pi.pair("Plugin presentation owner"), catalogDirectory = join(pi.rootDirectory, "presentation-catalog");
    await writeLibraryPackageCatalog(catalogDirectory, { hostUi: true, ...(reading && { hostAppearance: "fonts" }), liveStatus: !!liveStatus, remoteStatus: liveStatus === "remote" });
    const { extensionId } = await installLibraryExtension({ catalogDirectory }, owner);
    const mutate = async (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) => {
      const operation = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
      expect(operation.state).toBe(OperationState.SUCCEEDED);
    };
    const plugin = async () => (await owner.clients.extension.getExtension({ extensionId })).extension!;
    await mutate({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: (await plugin()).revision } });
    const attemptId = (await plugin()).setup?.attemptId;
    if (!attemptId) throw new Error("Missing the Pi package setup.");
    for (const fieldId of [EXTENSION_HOST_UI_PERMISSION, EXTENSION_HOST_UI_CONTEXT_PERMISSION, EXTENSION_COMPOSER_DRAFT_PERMISSION,
      ...(liveStatus ? [EXTENSION_LIVE_STATUS_PERMISSION] : []),
      ...(liveStatus === "remote" ? [EXTENSION_REMOTE_STATUS_PERMISSION] : []),
      extensionMessagePermission("transform"),
      ...(reading ? [extensionAppearancePermission("reading"), extensionAppearancePermission("bodyFont"), extensionAppearancePermission("codeFont")] : []),
      EXTENSION_HOST_UI_VISIBILITY_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_PET_PERMISSION]) {
      await mutate({ case: "submitExtensionSetupInteraction", value: {
        extensionId, expectedRevision: (await plugin()).revision, attemptId, fieldId, value: { case: "confirmed", value: true } } });
    }
    await mutate({ case: "completeExtensionSetup", value: { extensionId, expectedRevision: (await plugin()).revision, attemptId } });
    const binding = await plugin();
    return { owner, binding, extensionId, attemptId, mutate };
  }

  async function createPluginTask(owner: PairedClient, displayName: string, targetId = "workspace-real-pi") {
    const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName
    }));
    const result = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: receipt.operationId })).operation,
      operation => operation?.state === OperationState.SUCCEEDED || operation?.state === OperationState.FAILED, displayName);
    if (result?.state !== OperationState.SUCCEEDED) throw new Error(result?.error?.message ?? "Missing the original Pi task.");
    return sessionIdFrom(result);
  }

  mountedIt("mounts approved host views with live task status, switches the original subscription and withdraws a visible page", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: () => ({ kind: "text", text: "Unexpected model request" }) });
    try {
      const { owner, binding, extensionId, attemptId, mutate } = await installPiHostViews(pi, false, true);
      const first = await createPluginTask(owner, "First observed task"), second = await createPluginTask(owner, "Second observed task");
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(13_000);
      await pairLibraryBrowser(page, pi, "#/tasks/" + first);
      const bar = page.locator(".extension-host-statusbar");
      const status = (id: string) => bar.getByText("Visible task " + id, { exact: true });
      const open = bar.getByRole("button", { name: "View visible task", exact: true });
      const dialog = page.getByRole("dialog", { name: "View visible task", exact: true });
      const view = dialog.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await status(first).waitFor();
      expect(await bar.getByText("Plugin connected", { exact: true }).count()).toBe(1);
      expect(await bar.getByRole("button", { name: "Disabled task view" }).isDisabled()).toBe(true);
      expect(await bar.getByText("Hidden task view", { exact: true }).count()).toBe(0);
      await open.click();
      await waitFor(() => view.textContent(), value => value === first, "first observed task in its approved page");
      await page.goto(pi.baseUrl + "/#/tasks/" + second);
      await status(second).waitFor();
      expect(await status(first).count()).toBe(0);
      await dialog.waitFor({ state: "detached" });
      await open.click();
      await waitFor(() => view.textContent(), value => value === second, "replacement task and its own status subscription");
      await mutate({ case: "reviewExtensionHostUi", value: { extensionId, expectedRevision: binding.revision, attemptId,
        decision: { case: "enabled", value: false } } });
      await dialog.waitFor({ state: "detached" });
      await open.waitFor({ state: "detached" });
      expect(await status(second).count()).toBe(0);
      for (const sessionId of [first, second]) expect(pi.application.store.listRuns({ sessionId })).toHaveLength(0);
    } finally { await browser?.close(); browser = undefined; await pi.close(); }
  }, 120_000);

  mountedPeerIt("mounts approved host views for the controlling Device only and retires the remote status on revocation", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: () => ({ kind: "text", text: "Unexpected model request" }) });
    let agent: RunningPeerAgent | undefined;
    const peerHome = join(await realpath(pi.rootDirectory), "p");
    try {
      const { owner, extensionId } = await installPiHostViews(pi, false, "remote");
      const local = await createPluginTask(owner, "Local source");
      const target = await pi.pair("Plugin peer", DeviceKind.SERVICE);
      await mkdir(peerHome, { mode: 0o700 });
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(13_000);
      const [pairing] = await Promise.all([
        page.waitForResponse(item => item.ok() && new URL(item.url()).pathname.endsWith("/CompletePairing")),
        pairLibraryBrowser(page, pi, "#/tasks/" + local)
      ]);
      const result = fromBinary(CompletePairingResponseSchema, await pairing.body()).result;
      if (!result?.authKey || !result.device?.deviceId || !result.connection?.connectionId) throw new Error("Missing browser Device.");
      const controller: PairedClient = { clients: pi.clients(result.authKey), authKey: result.authKey,
        deviceId: result.device.deviceId, connectionId: result.connection.connectionId };
      const bar = page.locator(".extension-host-statusbar");
      await bar.getByText("Visible task " + local, { exact: true }).waitFor({ timeout: 30_000 });
      vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", peerHome);
      expect(homedir()).toBe(peerHome);
      agent = await RunningPeerAgent.start({ product: pi, target, recentPath: join(pi.rootDirectory, "peer-recent.json") });
      await authorizePeer(controller, target);
      const peer = requiredRoute((await waitForPeer(controller.clients, target.deviceId)).route);
      const sibling = join(await realpath(pi.rootDirectory), "peer-project");
      const selected = process.platform === "win32" ? sibling : sibling + " ";
      if (selected !== sibling) await mkdir(sibling);
      const created = await submit(controller.clients.operation, controller.connectionId,
        createPeerTargetMutation("pi", "Plugin peer project", peer, selected, true));
      expect(created.state, created.error?.message).toBe(OperationState.SUCCEEDED);
      if (created.result?.payload.case !== "target") throw new Error("Missing the approved peer project.");
      expect(created.result.payload.value.location?.kind).toMatchObject({ case: "devicePeer",
        value: { targetDeviceId: target.deviceId, workspaceRootDisplay: selected } });
      expect(await realpath(selected)).toBe(selected);
      const { targetId, workspaceId } = created.result.payload.value;
      const trust = await submit(controller.clients.operation, controller.connectionId, create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } }
      }));
      expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
      const sessionId = await createPluginTask(controller, "Peer status task", targetId);
      await page.goto(pi.baseUrl + "/#/tasks/" + sessionId);
      const status = bar.getByText("Visible task " + sessionId + " on " + target.deviceId, { exact: true });
      await status.waitFor();
      expect(await bar.getByText("Plugin connected", { exact: true }).count()).toBe(0);
      expect(await bar.getByRole("button", { name: "Disabled task view" }).count()).toBe(0);
      const open = bar.getByRole("button", { name: "View visible task", exact: true });
      const [opening] = await Promise.all([
        page.waitForRequest(item => item.method() === "POST" && new URL(item.url()).pathname.endsWith("/OpenExtensionHostUi")), open.click()
      ]);
      const request = fromBinary(OpenExtensionHostUiRequestSchema, opening.postDataBuffer()!);
      expect(request).toMatchObject({ extensionId, sessionId, remoteStatus: { targetDeviceId: target.deviceId },
        placement: { case: "contributionId", value: "current-page" }, statusSubscriptionId: expect.any(String) });
      const dialog = page.getByRole("dialog", { name: "View visible task", exact: true });
      const view = dialog.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => view.textContent(), value => value?.startsWith("{") === true, "paired task context");
      expect(JSON.parse((await view.textContent())!)).toEqual({ sessionId, deviceId: target.deviceId });
      await expect(owner.clients.extension.openExtensionHostUi(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const revoke = await submit(target.clients.operation, target.connectionId, create(OperationMutationSchema, {
        payload: { case: "setDeviceControllerAllowed", value: { controllerDeviceId: controller.deviceId, allowed: false } }
      }));
      expect(revoke.state, revoke.error?.message).toBe(OperationState.SUCCEEDED);
      await dialog.waitFor({ state: "detached" });
      await status.waitFor({ state: "detached" });
      expect(await open.count()).toBe(0);
      await expect(controller.clients.extension.openExtensionHostUi(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(pi.application.store.listRuns({ sessionId })).toHaveLength(0);
      await authorizePeer(controller, target);
      await waitForPeer(controller.clients, target.deviceId);
      await expect(controller.clients.extension.openExtensionHostUi(request)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const { binding } = pi.application.store.getSession(sessionId).descriptor;
      const sessions = join(peerHome, ".joko", "sessions");
      const roots = await readdir(sessions);
      expect(roots).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/u)]);
      const peerSessions = join(sessions, roots[0]!);
      const activePath = join(peerSessions, basename(binding.opaqueRef));
      const original = await readFile(activePath);
      expect(JSON.parse(original.toString().split("\n")[0]!)).toMatchObject({
        type: "session", id: binding.nativeSessionId, cwd: selected
      });
      for (const mutation of [archiveMutation(sessionId, true), deleteMutation(sessionId, true)]) {
        const receipt = await submit(controller.clients.operation, controller.connectionId, mutation);
        const completed = await waitFor(async () => {
          const current = (await controller.clients.operation.getOperation({ operationId: receipt.operationId })).operation;
          if (current?.state === OperationState.RUNNING) {
            const cleanup = pi.application.store.getSessionLifecycleCleanup(receipt.operationId);
            if (cleanup.failure) throw new Error("Cannot retire the original peer task: " + cleanup.failure);
          }
          return current;
        },
          operation => operation?.state === OperationState.SUCCEEDED || operation?.state === OperationState.FAILED,
          "delete archived peer task after reauthorization " + mutation.payload.case, 75_000);
        expect(completed?.state, completed?.error?.message).toBe(OperationState.SUCCEEDED);
        if (mutation.payload.case === "deleteSession") {
          expect(await submit(controller.clients.operation, controller.connectionId, mutation, receipt.operationId))
            .toMatchObject({ operationId: receipt.operationId, state: OperationState.SUCCEEDED });
        } else {
          expect(await readFile(activePath)).toEqual(original);
        }
      }
      const saved = await readdir(peerSessions);
      expect(saved).toEqual([expect.stringMatching(/^\.trash-[a-f0-9]{64}$/u)]);
      expect(await readFile(join(peerSessions, saved[0]!))).toEqual(original);
      await expect(readFile(activePath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(binding.opaqueRef)).rejects.toMatchObject({ code: "ENOENT" });
      if (selected !== sibling) expect(await readdir(sibling)).toEqual([]);
    } finally {
      try { await browser?.close(); browser = undefined; }
      finally {
        try { await agent?.stop(); } finally {
          vi.unstubAllEnvs();
          try { await pi.close({ removeRoot: false }); }
          finally { await stopPeerBroker(peerHome); }
          if (peerHome !== join(await realpath(pi.rootDirectory), "p")) throw new Error("The fixture directory changed.");
          await rm(pi.rootDirectory, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    }
  }, 180_000);

  mountedIt("mounts approved host views with independent reading and font styles on a real Pi reply", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: () => ({ kind: "text", text: "A measured reply with `inline code`." }) });
    try {
      const { owner, extensionId, mutate } = await installPiHostViews(pi, true);
      const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName: "Reading"
      }));
      const result = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: receipt.operationId })).operation,
        item => item?.state === OperationState.SUCCEEDED, "Pi reading task");
      const sessionId = sessionIdFrom(result!);
      const generation = BigInt(pi.application.store.getSession(sessionId).descriptor.binding.generation);
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(sessionId, generation, Array.from({ length: 18 }, (_, i) => `Line ${i + 1}`).join("\n"))));
      await waitFor(() => owner.clients.run.getRun({ runId }), response => response.run?.state === RunState.SUCCEEDED, "Pi reading reply", 25_000);
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(13_000);
      await pairLibraryBrowser(page, pi, "#/tasks/" + sessionId);
      const reply = page.locator(".message-assistant__body").filter({ hasText: "A measured reply" });
      const control = page.locator(".composer").getByRole("button", { name: "Inspect this task" });
      const task = page.locator(".composer").frameLocator("iframe[title='Task controls']").locator("#original-task");
      const appearance = (request: Record<string, unknown> = {}) => task.evaluate((_, input) =>
        Reflect.get(window, "jokoView").appearance(input), request);
      const measure = () => reply.evaluate(element => {
        const text = getComputedStyle(element), code = getComputedStyle(element.querySelector("code")!);
        return { body: [text.fontSize, text.fontStyle, text.fontWeight, text.lineHeight], width: element.clientWidth,
          code: [code.fontStyle, code.fontWeight, parseFloat(code.lineHeight) / parseFloat(code.fontSize)] };
      });
      await reply.locator("code").waitFor();
      const original = await waitFor(measure, actual => actual.width > 0, "laid out original reply");
      const reopenReply = async () => {
        await page.reload({ waitUntil: "domcontentloaded" });
        await reconnectSavedMountedNode(page, pi.baseUrl);
        if (!page.url().endsWith("#/tasks/" + sessionId)) await page.goto(pi.baseUrl + "/#/tasks/" + sessionId);
        await reply.locator("code").waitFor();
        await waitFor(measure, actual => actual.width > 0, "laid out restored reply");
      };
      await control.click();
      const initial = await appearance();
      expect(initial.result.values).toEqual({ codeFont: { family: "", size: 14 } });
      expect(await appearance({ patch: { uiFont: { weight: 500 } } })).toEqual({ ok: false, errorCode: "FIELD_NOT_DECLARED" });
      for (const resource of ["asset:missing", "asset:broken", "library:absent.ttf", `joko-media://blobs/${"0".repeat(64)}.bin`]) {
        expect(await appearance({ patch: { bodyFont: { resource }, reading: { maxWidth: 450 } } }))
          .toEqual({ ok: false, errorCode: "RESOURCE_UNAVAILABLE" });
        expect(await appearance()).toEqual(initial);
      }
      const resource = "asset:reading";
      const fontLoaded = () => reply.evaluate(element => {
        const name = getComputedStyle(element).fontFamily.split(",")[0]!.trim();
        return Array.from(document.fonts).some(face => face.family === name && /^JokoPlugin_[a-f0-9]{64}$/.test(name) && face.status === "loaded");
      });
      const change = await appearance({ ifRevision: initial.result.revision, patch: {
        bodyFont: { resource, weight: 550, style: "italic", size: 20 },
        codeFont: { weight: 700, style: "normal" }, reading: { maxWidth: 360, codeLineHeight: 1.25, bodyLineHeight: 1.8 }
      } });
      expect(change).toMatchObject({ ok: true, result: { values: { bodyFont: { resource } } } });
      expect(change.result.values.bodyFont).not.toHaveProperty("family");
      const checkReading = async () => {
        await waitFor(fontLoaded, loaded => loaded, "installed and decoded plugin font");
        const reading = await waitFor(measure, value => value.width === 360, "applied reading width");
        expect(reading.body).toEqual(["20px", "italic", "550", "36px"]);
        expect(reading.code.slice(0, 2)).toEqual(["normal", "700"]);
        expect(reading.code[2]).toBeCloseTo(1.25, 2);
        const prompt = page.locator(".message-user__content.is-collapsed");
        expect(await prompt.evaluate(element => element.clientHeight)).toBe(10 * 36);
      };
      await checkReading();
      await reopenReply();
      await checkReading();
      await control.click();
      expect((await appearance()).result.revision).toBe(change.result.revision);
      expect(await appearance({ reset: ["bodyFont", "reading", "codeFont"], ifRevision: change.result.revision })).toMatchObject({ ok: true });
      await waitFor(measure, actual => actual.body[0] === original.body[0], "restored message typography");
      expect(await measure()).toEqual(original);
      expect(await fontLoaded()).toBe(false);
      const api = owner.clients.extension;
      const binding = { extensionId, expectedRevision: (await api.getExtension({ extensionId })).extension!.revision };
      const { surface } = await api.openExtensionMainView(binding);
      if (!surface) throw new Error("Missing Library writer.");
      try {
        const { library } = await api.openExtensionLibrary({ ...binding, surfaceId: surface.surfaceId });
        const content = await readFile(join(pi.rootDirectory, "presentation-catalog", "packages", "library-surface", "reading.ttf"));
        const write = await api.callExtensionLibrary({ sessionId: library!.sessionId, call: create(ExtensionLibraryCallSchema, {
          operation: { case: "write", value: { path: "personal.ttf", content, ifNotExists: true } }
        }) });
        expect(write.result?.result).toMatchObject({ case: "write", value: { bytes: BigInt(content.length) } });
      } finally { await api.closeExtensionMainView({ surfaceId: surface.surfaceId }); }
      const personal = "library:personal.ttf";
      expect(await appearance({ patch: { bodyFont: { resource: personal }, reading: { maxWidth: 400 } } }))
        .toMatchObject({ ok: true, result: { values: { bodyFont: { resource: personal } } } });
      await waitFor(fontLoaded, loaded => loaded, "font read from the plugin's own Library before withdrawal");
      await waitFor(measure, value => value.width === 400, "Library reading width before withdrawal");
      const extension = (await owner.clients.extension.getExtension({ extensionId })).extension!;
      await mutate({ case: "setExtensionEnabled", value: { extensionId, expectedRevision: extension.revision, enabled: false } });
      const checkRetiredFont = async () => {
        const reading = await waitFor(() => reply.evaluate(element => ({
          width: element.clientWidth,
          installed: [getComputedStyle(element).fontFamily, ...Array.from(document.fonts).map(face => face.family)]
            .some(name => name.includes("JokoPlugin_")),
        })), value => value.width > 0 && !value.installed, "laid out reply without the retired font");
        expect(reading).toEqual({ width: 400, installed: false });
      };
      await checkRetiredFont();
      await reopenReply();
      await checkRetiredFont();
    } finally {
      await browser?.close();
      browser = undefined;
      await pi.close();
    }
  }, 100_000);

  mountedIt("mounts approved host views with settings that real Pi can discover, change and reset only with approval", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), answer = "Plugin preferences verified.";
    const replies: { ok: boolean; data?: { revision?: string }; errorCode?: string }[] = [];
    const defaults = { labels: false, scale: 1, prefix: "", placement: "before" };
    const patch = { labels: true, scale: 1.5, prefix: "Reviewed", placement: "after" };
    let section: string;
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: ({ request }) => {
        const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
        if (last?.role === "tool") replies.push(JSON.parse(last.content));
        const call = (name: string, args: Record<string, unknown>) => ({ kind: "tool" as const,
          name: "mcp__joko_session_helper__call_tool", arguments: { name, args }, callId: "plugin-setting-" + replies.length });
        switch (replies.length) {
          case 0: return call("list_app_settings", { query: "plugins." });
          case 1: case 4: case 7: return call("get_app_settings", { section });
          case 2: case 3: case 5: return call("update_app_settings", { section, expectedRevision: replies[1]?.data?.revision, patch });
          case 6: return call("reset_app_settings", { section, expectedRevision: replies[4]?.data?.revision });
          default: return { kind: "text", text: answer };
        }
      } });
    try {
      const { owner, binding, extensionId } = await installPiHostViews(pi);
      section = "plugins." + extensionId;
      const installedSettings = async () => readPluginSettingSnapshot(await owner.clients.extension.getExtensionHostSettings({
        extensionId, expectedRevision: binding.revision
      }), extensionId, binding.revision!.value);
      const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
        displayName: "Original plugin preferences", permissionMode: PermissionMode.BYPASS_PERMISSIONS, effortId: "off"
      })));
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      await pairLibraryBrowser(page, pi, "#/tasks/" + sessionId);
      await page.locator(".composer-rich-editor__content[contenteditable=true]").fill("Review plugin preferences, then restore the defaults.");
      await page.locator(".composer__send").getByRole("button", { name: "Send", exact: true }).click();
      for (const [count, choice] of [[2, "Deny"], [3, "Allow once"], [6, "Allow once"]] as const) {
        await expect.poll(() => replies.length === count || replies.map(r => r.errorCode ?? r.ok), { timeout: 25_000 }).toBe(true);
        const decision = page.locator(".decision-options .decision-option").filter({ hasText: choice });
        await decision.waitFor({ timeout: 15_000 });
        expect((await installedSettings()).value).toEqual(count === 6 ? patch : defaults);
        await decision.click();
      }
      await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 25_000 });
      expect(replies).toMatchObject([
        { ok: true, data: { sections: [{ section, scope: "local_node", requiresOwnerApproval: true }] } },
        { ok: true, data: { section, value: defaults, patchSchema: { properties: { scale: { minimum: 0.25, maximum: 2 } } } } },
        { ok: false, errorCode: "PERMISSION_DENIED" },
        { ok: true, data: { approved: true, revision: replies[4]?.data?.revision, value: patch } },
        { ok: true, data: { section, value: patch } },
        { ok: false, errorCode: "PRECONDITION_FAILED" },
        { ok: true, data: { approved: true, revision: replies[7]?.data?.revision } },
        { ok: true, data: { section, value: defaults, customizedKeys: [] } }
      ]);
      expect((await installedSettings()).value).toEqual(defaults);
      await page.goto(pi.baseUrl + "/#/settings/tools");
      const panel = page.locator(".extension-host-settings");
      await panel.locator("summary").click();
      expect(await panel.getByRole("textbox", { name: "Label prefix" }).inputValue()).toBe("");
      expect(await panel.getByRole("checkbox", { name: "Show labels" }).isChecked()).toBe(false);
    } finally {
      await browser?.close();
      browser = undefined;
      await pi.close();
    }
  }, 150_000);

  mountedIt("mounts approved host views and withdraws a selected tool approval while its caller stays connected", async () => {
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"),
      workspaceTrusted: true, enableInternalServer: true, webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")) });
    try {
      const { owner, binding, extensionId, attemptId, mutate } = await installPiHostViews(pi);
      const sessionId = await createPluginTask(owner, "Connected Pi task");
      const current = (await owner.clients.session.getSession({ sessionId })).session!;
      // Keep this RPC open. No renderer is present to cancel the original prompt.
      const invoke = owner.clients.extension.invokeExtensionHostUi({
        extensionId, expectedRevision: binding.revision, sessionId,
        expectedSessionGeneration: current.nativeBinding!.runtimeGeneration,
        placement: { case: "contributionId", value: "selected-tool" }, selectedText: " Pi plugin "
      }).catch((error: unknown) => error);
      const approval = await waitFor(async () => (await owner.clients.interaction.listInteractions({ sessionId })).interactions
        .find(item => item.state === InteractionState.PENDING && item.request.case === "permission"),
      item => !!item, "pending original selection approval");
      if (approval?.request.case !== "permission") throw new Error("Missing the plugin tool approval.");
      expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
      await mutate({ case: "reviewExtensionHostUi", value: { extensionId, expectedRevision: binding.revision, attemptId,
        decision: { case: "enabled", value: false } } });
      const dismissed = await waitFor(() => owner.clients.interaction.getInteraction({ interactionId: approval.interactionId }),
        result => result.interaction?.state === InteractionState.DISMISSED, "dismissal without client cancellation");
      expect(dismissed.interaction?.resolution?.decision)
        .toMatchObject({ case: "dismissal", value: { reason: "The Backend cancelled its native interaction request." } });
      expect(await invoke).toMatchObject({ code: Code.FailedPrecondition });
      expect(pi.application.store.listRuns({ sessionId })).toHaveLength(0);
    } finally { await pi.close(); }
  }, 60_000);

  mountedIt("mounts approved host views over a real Pi answer and cancels pending composer approval on task change and withdrawal", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), answer = "Original Pi plugin evidence";
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: () => ({ kind: "text", text: answer }) });
    try {
      const { owner, binding, extensionId, attemptId, mutate } = await installPiHostViews(pi);
      const source = await createPluginTask(owner, "Original Pi answer"), alternate = await createPluginTask(owner, "Alternate Pi task");
      const generation = BigInt(pi.application.store.getSession(source).descriptor.binding.generation);
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(source, generation, "Display the original Pi answer")));
      await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "real Pi answer", 25_000);
      const pending = async (sessionId: string) => (await owner.clients.interaction.listInteractions({ sessionId })).interactions
        .find(item => item.state === InteractionState.PENDING && item.request.case === "permission");
      const approval = async (sessionId: string) => {
        const item = await waitFor(() => pending(sessionId), value => !!value, "pending original composer approval");
        if (item?.request.case !== "permission") throw new Error("Missing original composer approval.");
        expect(item.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
        return item.interactionId;
      };
      const decision = (interactionId: string, state: InteractionState) =>
        waitFor(() => owner.clients.interaction.getInteraction({ interactionId }), item => item.interaction?.state === state, InteractionState[state]);
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(13_000);
      await pairLibraryBrowser(page, pi, "#/tasks/" + source);
      const originalSelector = `main[data-input-session-id="${source}"]`;
      const originalTask = page.locator(originalSelector);
      const timeline = page.locator(".timeline-shell");
      await timeline.getByText(answer, { exact: true }).waitFor();
      const display = timeline.locator("select.extension-host-display");
      await display.waitFor();
      const selectSnippet = async () => {
        // The stream restores its scroll position and installs selection handlers
        // after mounting. A later scroll correctly dismisses the quote toolbar.
        const selector = originalSelector + " .timeline-shell .timeline[data-joko-selection-quote-context] .message-assistant__body[data-extension-selection]";
        const reply = page.locator(selector);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await reply.hover();
        // Hover can reveal controls while the original timeline is still restoring.
        // Confirm both visible carets on the same text node before one real drag.
        // The installed Playwright polls truthiness synchronously. An async
        // predicate would hand it a truthy Promise even for an unstable frame.
        const frames = await page.evaluateHandle(() => ({
          previous: undefined as { node: Node; start: number; end: number; y: number } | undefined
        }));
        const ready = await page.waitForFunction(({ selector, answer, text, frames }) => {
          const previous = frames.previous;
          frames.previous = undefined;
          const replies = document.querySelectorAll(selector);
          const body = replies[0];
          if (replies.length !== 1 || !body?.isConnected || body.textContent !== answer) return false;
          const node = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode();
          if (!node || node.textContent !== answer) return false;
          const left = answer.indexOf(text), right = left + text.length;
          const range = document.createRange();
          range.setStart(node, left);
          range.setEnd(node, right);
          const measure = () => {
            if (!node.isConnected || !body.contains(node) || range.getClientRects().length !== 1) return;
            const box = range.getBoundingClientRect();
            const start = Math.round(box.left), end = Math.round(box.right), y = Math.round(box.top + box.height / 2);
            const hits = (x: number, offset: number) => {
              const caret = document.caretPositionFromPoint(x, y);
              return body.contains(document.elementFromPoint(x, y)) && caret?.offsetNode === node && caret.offset === offset;
            };
            if (start < end && hits(start, left) && hits(end, right)) return { start, end, y };
          };
          const next = measure();
          if (!next) return false;
          frames.previous = { node, ...next };
          if (previous?.node !== node || next.start !== previous.start || next.end !== previous.end || next.y !== previous.y) return false;
          window.getSelection()!.removeAllRanges();
          // Keep the original text node alive in the handle. Re-querying after a
          // task transition could silently inspect a replacement at identical bounds.
          const sample = () => {
            const selection = document.getSelection();
            const inReply = node.isConnected && selection?.rangeCount === 1 && selection.anchorNode === node && selection.focusNode === node;
            return {
              text: inReply ? selection.toString() : undefined,
              state: { connected: node.isConnected, inReply, collapsed: selection?.isCollapsed, position: measure(),
                from: selection?.anchorOffset, to: selection?.focusOffset,
                composerFocused: !!document.activeElement?.closest(".composer-rich-editor") }
            };
          };
          return { position: next, sample };
        }, { selector, answer, text: " Pi plugin ", frames }).finally(() => frames.dispose());
        try {
          const drag = await ready.evaluate(value => value && value.position);
          if (!drag) throw new Error("Missing the exact original Pi reply carets.");
          // Give each phase of the one physical gesture its own presented frame.
          // No application selection changes or subsequent attempts during the drag.
          const sampleFrame = () => ready.evaluate(async value => {
            await new Promise(requestAnimationFrame);
            if (!value) throw new Error("Missing the original Pi reply.");
            return value.sample();
          });
          await page.mouse.move(drag.start, drag.y);
          await page.mouse.down();
          const pressed = await sampleFrame();
          await page.mouse.move(drag.end, drag.y, { steps: 6 });
          const extended = await sampleFrame();
          await page.mouse.up();
          const released = await sampleFrame();
          const trace = JSON.stringify({ drag, pressed: pressed.state, extended: extended.state, released: released.state });
          expect(pressed.state, trace).toMatchObject({ connected: true, inReply: true, collapsed: true, from: 8, to: 8 });
          expect(extended.text, trace).toBe(" Pi plugin ");
          expect(released.text, trace).toBe(" Pi plugin ");
        } finally { await ready.dispose(); }
      };
      await selectSnippet();
      const inspect = page.getByRole("button", { name: "Inspect selected reply" });
      await inspect.waitFor();
      // Exercise the timeline's copy listener without writing to the host clipboard.
      expect(await timeline.locator(".message-assistant__body").evaluate(body => ({
        allowed: body.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true })),
        selected: window.getSelection()?.toString()
      }))).toEqual({ allowed: true, selected: " Pi plugin " });
      await page.locator(".selection-quote-actions").waitFor({ state: "detached" });
      expect(await pending(source)).toBeUndefined();
      await selectSnippet();
      await inspect.waitFor();
      expect(await page.getByRole("button", { name: "User selection only" }).count()).toBe(0);
      expect(await pending(source)).toBeUndefined();
      await inspect.click();
      const dialog = page.getByRole("dialog", { name: "Inspect selected reply" });
      const selectedView = dialog.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => selectedView.textContent(), text =>
        text === source + ":" + JSON.stringify({ filter: "snippet", selection: " Pi plugin " }), "only clicked text in the original isolated view");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await selectSnippet();
      await page.getByRole("button", { name: "Annotate selected reply" }).click();
      const selectionApproval = await approval(source);
      await page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" }).click();
      expect((await decision(selectionApproval, InteractionState.RESOLVED)).interaction?.resolution?.decision)
        .toMatchObject({ case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE } });
      await waitFor(async () => (await owner.clients.extension.listExtensionHostUiItems({ extensionId, sessionId: source,
        expectedRevision: binding.revision, expectedSessionGeneration: generation, contributionId: "options-list" })).items[0]?.title,
      value => value === "Selected text received", "original task and exact untrimmed snippet received by the approved tool");
      const overlay = timeline.getByRole("button", { name: "Overlay this reply" });
      expect(await overlay.count()).toBe(1);
      // The desktop action row is pointer-inert until its owning reply is hovered.
      await timeline.getByText(answer, { exact: true }).hover();
      await overlay.click();
      const displayApproval = await approval(source);
      await page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" }).click();
      await decision(displayApproval, InteractionState.RESOLVED);
      await timeline.getByText("Approved temporary display", { exact: true }).waitFor();
      expect(await timeline.getByText(answer, { exact: true }).count()).toBe(0);
      const annotation = timeline.frameLocator(".extension-message-view iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => annotation.textContent(), text => text === source, "approved reply view in the original task");
      expect(await annotation.evaluate(() => "draft" in Reflect.get(window, "joko").taskContext)).toBe(false);
      expect(await annotation.evaluate(() => "visibility" in Reflect.get(window, "jokoView"))).toBe(false);
      expect(await pending(source)).toBeUndefined();
      await timeline.getByRole("button", { name: "Restore original reply" }).click();
      await timeline.getByText(answer, { exact: true }).waitFor();
      expect(await timeline.locator(".extension-message-view").count()).toBe(0);
      expect(await display.count()).toBe(1);
      expect(await display.locator("option").nth(1).textContent()).toContain("Answer details");
      await display.selectOption({ index: 1 });
      const body = timeline.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await waitFor(() => body.textContent(), text => text === "assistant:" + answer, "the current Pi answer in the approved view");
      expect(await body.evaluate(() => "draft" in Reflect.get(window, "joko").taskContext)).toBe(false);
      expect(await body.evaluate(() => "visibility" in Reflect.get(window, "jokoView"))).toBe(false);
      const composer = page.locator(".composer"), control = composer.getByRole("button", { name: "Inspect this task", exact: true });
      const inline = composer.frameLocator("iframe[title='Task controls']").locator("#original-task");
      await control.click();
      await waitFor(() => inline.textContent(), text => text === source, "the original composer view");
      const editor = composer.locator(".composer-rich-editor__content[contenteditable=true]");
      const approvalTraffic: string[] = [];
      page.on("response", response => {
        if (response.url().endsWith("/CallExtensionComposerProvider")) approvalTraffic.push("response-" + response.status());
      });
      page.on("requestfailed", request => {
        if (request.url().endsWith("/CallExtensionComposerProvider")) approvalTraffic.push("aborted");
      });
      await editor.click();
      await page.keyboard.insertText("/preview");
      const approved = await approval(source);
      const allow = page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" });
      const waiting = page.locator(".session-composer-layer[hidden][inert] .composer");
      await waiting.waitFor({ state: "attached" });
      expect(await waiting.evaluate(element => element.contains(element.ownerDocument.activeElement))).toBe(false);
      await allow.click();
      expect((await decision(approved, InteractionState.RESOLVED)).interaction?.resolution?.decision)
        .toMatchObject({ case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE } });
      try {
        await composer.getByText("Preview plugin note", { exact: true }).click();
      } catch (cause) {
        const state = await page.evaluate(() => ({
          pending: !!document.querySelector(".session-composer-layer[hidden]"),
          typed: !!document.querySelector("[data-composer-typed-command-palette]"),
          originalDraft: document.querySelector(".composer-rich-editor__content")?.textContent === "/preview",
          editorFocused: !!document.activeElement?.closest(".composer-rich-editor")
        }));
        throw new Error("Missing approved completion " + JSON.stringify({ ...state, approvalTraffic }), { cause });
      }
      await waitFor(() => editor.textContent(), text => text === "Note selected", "the approved completion in the original task");
      expect(await body.textContent()).toBe("assistant:" + answer);
      await editor.focus();
      await editor.press("ControlOrMeta+a");
      await page.keyboard.insertText("/preview");
      const abandoned = await approval(source);
      await allow.waitFor();
      await page.goto(pi.baseUrl + "/#/tasks/" + alternate);
      await page.locator(".session-header").getByRole("button", { name: "Alternate Pi task" }).waitFor();
      expect((await decision(abandoned, InteractionState.DISMISSED)).interaction?.resolution?.decision)
        .toMatchObject({ case: "dismissal", value: { reason: "The Backend cancelled its native interaction request." } });
      await body.waitFor({ state: "detached" });
      expect(await pending(alternate)).toBeUndefined();
      await control.click();
      await waitFor(() => inline.textContent(), text => text === alternate, "the current task owns its composer");
      await editor.click();
      expect(await editor.textContent()).not.toContain("preview");
      await composer.evaluate(element => {
        const transfer = new DataTransfer(), bytes = new Uint8Array(270000);
        bytes[0] = 41; bytes[269999] = 42;
        transfer.items.add(new File([bytes], "Input.NOTES", { type: "application/octet-stream" }));
        element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
      });
      const withdrawn = await approval(alternate);
      await allow.waitFor();
      await mutate({ case: "reviewExtensionHostUi", value: { extensionId, expectedRevision: binding.revision, attemptId,
        decision: { case: "enabled", value: false } } });
      expect((await decision(withdrawn, InteractionState.DISMISSED)).interaction?.resolution?.decision)
        .toMatchObject({ case: "dismissal", value: { reason: "The Backend cancelled its native interaction request." } });
      await control.waitFor({ state: "detached" });
      await editor.waitFor();
      expect(await editor.textContent()).not.toContain("Note processed");
      expect(await composer.getByText("Processed.txt", { exact: true }).count()).toBe(0);
      expect(pi.application.store.listRuns({ sessionId: alternate })).toHaveLength(0);
      await page.goto(pi.baseUrl + "/#/tasks/" + source);
      await originalTask.locator(".session-header").getByRole("button", { name: "Original Pi answer", exact: true }).waitFor();
      await originalTask.locator(".timeline-shell").getByText(answer, { exact: true }).waitFor();
      expect(await display.count()).toBe(0);
      await selectSnippet();
      try {
        await page.locator(".selection-quote-actions").waitFor();
      } catch (cause) {
        const state = await page.evaluate(id => {
          const selection = document.getSelection();
          const reply = document.querySelector(".timeline[data-joko-selection-quote-context] .message-assistant__body");
          return {
            original: reply?.closest("main")?.dataset.inputSessionId === id,
            rangeInReply: !!selection?.rangeCount && !!reply?.contains(selection.getRangeAt(0).commonAncestorContainer),
            snippet: selection?.toString() === " Pi plugin ",
            composerFocused: !!document.activeElement?.closest(".composer-rich-editor")
          };
        }, source);
        throw new Error("Missing quote actions after plugin revocation " + JSON.stringify(state), { cause });
      }
      await editor.waitFor();
      expect(await originalTask.evaluate(main => main.ownerDocument.getSelection()?.toString())).toBe(" Pi plugin ");
      expect(await page.locator("[data-plugin-selection]").count()).toBe(0);
      expect(await pending(source)).toBeUndefined();
      expect(pi.application.store.listRuns({ sessionId: source }).map(item => item.descriptor.id)).toEqual([runId]);
    } finally {
      await browser?.close();
      browser = undefined;
      await pi.close();
    }
  }, 120_000);

  mountedIt("mounts approved host views with the installed task SDK and a real Pi queue, retiring stale tool permission", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    let start = 1;
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: ({ request }) => {
        const body = JSON.stringify(request.body);
        const tools = (request.body as { tools?: readonly { function?: { name?: string } }[] }).tools ?? [];
        const name = tools.find(tool => tool.function?.name?.endsWith("run_plugin_tasks"))?.function?.name;
        if (body.includes("Original SDK task context")) return { kind: "text", text: "SDK task finished" };
        if (start && name && body.includes("Run the installed SDK")) {
          const callId = "sdk-dispatch-" + start;
          start = 0;
          return { kind: "tool", name, arguments: {}, callId };
        }
        return { kind: "text", text: "SDK call settled" };
      }
    });
    try {
      const owner = await pi.pair("Plugin SDK owner"), catalogDirectory = join(pi.rootDirectory, "sdk-catalog");
      const route = { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
      const groups = pi.application.providerGroups!.taskModels, catalog = groups.list();
      const source = catalog.sources.find(item => item.available && item.source?.backendId === "pi"
        && item.source.providerId === route.providerId && item.source.modelId === route.modelId)?.source;
      if (!source) throw new Error("Missing real Pi model for the plugin SDK.");
      groups.save(catalog.config?.revision ?? 0n, [create(TaskModelGroupSchema, {
        groupId: "sdk-review", name: "SDK review", strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
      })]);
      await writeLibraryPackageCatalog(catalogDirectory, { taskSdk: route });
      const installed = await installLibraryExtension({ catalogDirectory }, owner);
      expect(installed.permissions).toContainEqual(expect.objectContaining({ permissionId: "runtime-managed-tasks", granted: true }));
      const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
        ...route, backendId: "pi", targetId: "workspace-real-pi", displayName: "SDK source"
      }));
      const completed = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: receipt.operationId })).operation,
        operation => operation?.state === OperationState.SUCCEEDED || operation?.state === OperationState.FAILED, "plugin tool source");
      if (completed?.state !== OperationState.SUCCEEDED) throw new Error(completed?.error?.message ?? "No Pi task.");
      const sessionId = sessionIdFrom(completed), store = pi.application.store;
      const managed = () => store.listSessions().filter(item => item.descriptor.id !== sessionId);
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
      await pairLibraryBrowser(page, pi, "#/tasks/" + sessionId);
      await page.locator(".session-header").getByRole("button", { name: "SDK source" }).waitFor();
      const requestDispatch = async () => {
        const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
        const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
          sendInputMutation(sessionId, generation, "Run the installed SDK")));
        const approval = await waitFor(async () => (await owner.clients.interaction.listInteractions({ sessionId })).interactions
          .find(item => item.runId === runId && item.state === InteractionState.PENDING && item.request.case === "permission"),
        item => item !== undefined, "original SDK tool approval", 20_000);
        if (approval?.request.case !== "permission") throw new Error("Missing SDK approval.");
        expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
        return { runId, interactionId: approval.interactionId };
      };
      const settled = (runId: string) => waitFor(() => owner.clients.run.getRun({ runId }),
        result => result.run !== undefined && [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED, RunState.CANCELLED].includes(result.run.state),
        "original Pi SDK turn", 32_000);
      const allow = page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" });
      const first = await requestDispatch();
      expect(managed()).toHaveLength(0);
      await allow.click({ timeout: 15_000 });
      const approved = await waitFor(() => owner.clients.interaction.getInteraction({ interactionId: first.interactionId }),
        item => item.interaction?.state === InteractionState.RESOLVED, "original SDK tool receipt");
      expect(approved.interaction?.resolution?.decision).toMatchObject({ case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE } });
      expect((await settled(first.runId)).run?.state).toBe(RunState.SUCCEEDED);
      const providerInputs = pi.providerRequests.map(request => JSON.stringify(request.body));
      const error = providerInputs.find(value => value.includes("SDK_FAILURE_"));
      if (error) throw new Error(error.slice(error.indexOf("SDK_FAILURE_"), error.indexOf("SDK_FAILURE_") + 145));
      expect(providerInputs.some(value => value.includes("SDK_RECEIPT_OK"))).toBe(true);
      expect(providerInputs.some(value => value.includes("Review SDK evidence") && value.includes("Original SDK task context")
        && value.includes("SDK board") && value.includes("Review room") && value.includes("board-42")
        && value.includes("The sender is not the local user."))).toBe(true);
      expect(managed()).toHaveLength(1);
      const task = managed()[0]!.descriptor;
      expect(task).toMatchObject({ backendId: "pi", ...route, permissionMode: "ask" });
      expect(groups.binding(task.id)).toMatchObject({ groupId: "sdk-review", rotationCommitted: true });
      const queue = store.listQueueItems({ sessionId: task.id });
      expect(queue).toHaveLength(1);
      expect(queue[0]!.state).toBe("completed");
      expect(queue[0]!.body.files.map(file => file.blob.fileName)).toEqual(["user.txt", "context.txt"]);
      for (const file of queue[0]!.body.files) expect(store.getArtifact(file.blob.id)).toMatchObject({ sessionId: task.id, runId: queue[0]!.runId });
      start = 2;
      const withdrawn = await requestDispatch();
      await allow.waitFor();
      const { extensionId } = installed;
      const extension = (await owner.clients.extension.getExtension({ extensionId })).extension!;
      const disabled = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
        payload: { case: "setExtensionEnabled", value: { extensionId, expectedRevision: extension.revision, enabled: false } }
      }));
      expect(disabled.state).toBe(OperationState.SUCCEEDED);
      const prior = await owner.clients.interaction.getInteraction({ interactionId: withdrawn.interactionId });
      if (prior.interaction?.state === InteractionState.PENDING) await allow.click({ timeout: 10_000 });
      await settled(withdrawn.runId);
      expect((await owner.clients.extension.getExtension({ extensionId })).extension?.enabled).toBe(false);
      expect(managed().map(value => value.descriptor.id)).toEqual([task.id]);
      expect(store.listQueueItems({ sessionId: task.id })).toHaveLength(1);
    } finally {
      await browser?.close();
      browser = undefined;
      await pi.close();
    }
  }, 120_000);

  screenIt("runs the installed task SDK on the authenticated paired Pi computer and rejects a replaced grant",
    () => exercisePairedPluginTask(requiredEnvironment("JOKO_BROWSER_EXECUTABLE")), 150_000);

  screenIt("opens the installed local MCP App only for the original Desktop and fences each private asset",
    () => verifyLocalAppService(requiredEnvironment("JOKO_BROWSER_EXECUTABLE")), 120_000);

  mountedIt("dispatches the installed card shortcut once and remembers settled card measurements in Chromium", async () => {
    let publish = true;
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const pi = await RealPiSystemFixture.start({ externalBrowserExecutable: executablePath, workspaceTrusted: true, enableInternalServer: true,
      webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")),
      providerResponder: ({ request }) => {
        const tools = (request.body as { tools?: readonly { function?: { name?: string } }[] }).tools ?? [];
        const name = tools.find(tool => tool.function?.name?.endsWith("publish_card"))?.function?.name;
        if (publish && name) {
          publish = false;
          return { kind: "tool", name, arguments: {}, callId: "publish-original-card" };
        }
        return { kind: "text", text: "The workspace card is ready." };
      }
    });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const uri = "joko-media://blobs/" + createHash("sha256").update(png).digest("hex") + ".png";
    const dataUrl = "data:image/png;base64," + png.toString("base64");
    const response = toBinary(ExtensionCardServiceReadMediaResponseSchema, create(ExtensionCardServiceReadMediaResponseSchema, { dataUrl }));
    let releaseImage: () => void = () => {};
    try {
      const owner = await pi.pair("Installed card owner"), catalogDirectory = join(pi.rootDirectory, "card-catalog");
      await writeLibraryPackageCatalog(catalogDirectory, { cardFixtureUri: uri });
      const installed = await installLibraryExtension({ catalogDirectory }, owner);
      expect(installed.permissions).toContainEqual(expect.objectContaining({ permissionId: "runtime-card", granted: true }));
      const createTask = async (displayName: string) => {
        const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
          backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName
        }));
        const completed = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: receipt.operationId })).operation,
          operation => operation?.state === OperationState.SUCCEEDED || operation?.state === OperationState.FAILED, displayName);
        if (completed?.state !== OperationState.SUCCEEDED) {
          throw new Error(completed?.error?.message ?? `Failed to create ${displayName}.`);
        }
        return sessionIdFrom(completed);
      };
      const sessionId = await createTask("Original card task"), alternateId = await createTask("Task without a card");
      const initialRunCount = () => pi.application.store.listRuns({ sessionId }).length;
      const generation = BigInt(pi.application.store.getSession(sessionId).descriptor.binding.generation);
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
      const readMediaRpc = "**/joko.v1.ExtensionCardService/ReadMedia";
      let held = new Promise<void>(resolveImage => { releaseImage = resolveImage; });
      await page.route(readMediaRpc, async route => {
        const body = route.request().postDataBuffer();
        const media = body ? fromBinary(ExtensionCardServiceReadMediaRequestSchema, body) : undefined;
        if (media?.uri !== uri || media.sessionId !== sessionId || !media.cardId) { await route.continue(); return; }
        await held;
        await route.fulfill({ contentType: "application/proto", body: Buffer.from(response) }).catch(() => undefined);
      });
      await pairLibraryBrowser(page, pi, "#/tasks/" + sessionId);
      const header = page.locator(".session-header");
      await header.getByRole("button", { name: "Original card task" }).waitFor();
      const mediaRead = page.waitForRequest(readMediaRpc);
      void mediaRead.catch(() => undefined);
      const turn = await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(sessionId, generation, "Publish the original task card."));
      expect(turn.state).toBe(OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(turn);
      const approval = await waitFor(async () => (await owner.clients.interaction.listInteractions({ sessionId })).interactions
        .find(item => item.runId === runId && item.state === InteractionState.PENDING && item.request.case === "permission"),
      item => item !== undefined, "original card tool approval", 20_000);
      if (approval?.request.case !== "permission") throw new Error("Missing the original card tool approval.");
      expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
      await page.locator(".decision-options .decision-option").filter({ hasText: "Allow once" }).click({ timeout: 15_000 });
      const resolved = await waitFor(() => owner.clients.interaction.getInteraction({ interactionId: approval.interactionId }),
        result => result.interaction?.state === InteractionState.RESOLVED, "original card tool approval receipt");
      expect(resolved.interaction?.resolution?.decision).toMatchObject({
        case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE }
      });
      const completed = await waitFor(() => owner.clients.run.getRun({ runId }),
        result => result.run !== undefined && [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED, RunState.CANCELLED].includes(result.run.state),
        "real Pi work card turn", 25_000).catch(error => {
        const eventTypes = pi.application.store.listEvents({ sessionId, limit: 30 }).map(event => event.payload.type);
        const runtimeWarnings = pi.application.store.listDiagnostics({ limit: 12 })
          .filter(item => item.severity === "warning" || item.severity === "error")
          .map(item => item.code);
        throw new Error(`The card turn issued ${pi.providerRequests.length} provider requests. Events: ${eventTypes.join(", ")}. Diagnostics: ${runtimeWarnings.join(", ")}.`, { cause: error });
      });
      expect(completed.run?.state).toBe(RunState.SUCCEEDED);
      const cardEvent = pi.application.store.listEvents({ sessionId, limit: 100 })
        .find(event => event.payload.type === "extension_card_changed");
      const messages = pi.providerRequests.at(-1)?.body.messages as readonly { role: string; content?: unknown }[] | undefined;
      const toolResult = messages?.findLast(message => message.role === "tool")?.content;
      expect(cardEvent?.payload, JSON.stringify(toolResult)).toMatchObject({
        type: "extension_card_changed", card: { sessionId, html: expect.stringContaining(uri), height: 600 }
      });
      const media = fromBinary(ExtensionCardServiceReadMediaRequestSchema, (await mediaRead).postDataBuffer()!);
      expect(media).toMatchObject({ sessionId, uri });
      const poster = page.getByRole("main", { name: "Original card task", exact: true }).locator("iframe.extension-card__poster");
      // Settlement, late media and viewport changes can each replace a virtualized
      // row. Sample the live document, its original image and the revision cache together.
      const samplePoster = () => poster.evaluateAll(async (nodes, originalUri) => {
        const frame = nodes[0];
        if (nodes.length !== 1 || !(frame instanceof HTMLIFrameElement)) return null;
        frame.scrollIntoView({ block: "nearest", behavior: "instant" });
        const doc = frame.contentDocument;
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (!frame.isConnected || !doc || doc !== frame.contentDocument) return null;
        const image = doc.querySelector<HTMLImageElement>('img[alt="Late workspace image"][data-joko-image]');
        const bounds = frame.getBoundingClientRect();
        if (!image?.getClientRects().length || image.dataset.jokoImage !== originalUri || !bounds.width || !bounds.height) return null;
        const records = JSON.parse(localStorage.getItem("joko.extensionCardHeights.v1") ?? "[]") as [string, number][];
        return { height: Math.round(bounds.height), src: image.getAttribute("src"), loaded: image.complete && image.naturalWidth > 0, records };
      }, uri);
      const pendingPoster = () => waitFor(samplePoster, value => value !== null, "pending image on the original task poster", 12_000);
      const initial = await pendingPoster();
      expect(initial?.src).toBe(EXTENSION_CARD_IMAGE_PLACEHOLDER);
      const settledHeights = () => page.evaluate(() => JSON.parse(localStorage.getItem("joko.extensionCardHeights.v1") ?? "[]") as [string, number][]);
      const measuredPoster = async (label: string, matches: (height: number) => boolean) => {
        const sample = await waitFor(samplePoster, value => value !== null && value.loaded && value.src === dataUrl
          && value.records.length === 1 && matches(value.records[0]![1])
          && Math.abs(value.height - value.records[0]![1]) <= 2, label, 12_000);
        expect(sample?.src).toBe(dataUrl);
        expect(Math.abs(sample!.height - sample!.records[0]![1])).toBeLessThanOrEqual(2);
        return sample!.records;
      };
      expect(initial?.records).toEqual([]);
      expect(await settledHeights()).toEqual([]);
      expect(initial?.height).toBeGreaterThanOrEqual(600);
      releaseImage();
      const wide = await measuredPoster("settled wide card height with original image", height => height < 600);
      await page.setViewportSize({ width: 480, height: 900 });
      const narrow = await measuredPoster("the same card revision measured at the narrow viewport", height => height > wide[0]![1] + 15);
      expect(narrow[0]![0]).toBe(wide[0]![0]);

      held = new Promise<void>(resolveImage => { releaseImage = resolveImage; });
      const reloadMedia = page.waitForRequest(readMediaRpc);
      void reloadMedia.catch(() => undefined);
      await page.reload({ waitUntil: "domcontentloaded" });
      await reconnectSavedMountedNode(page, pi.baseUrl);
      if (!page.url().endsWith("#/tasks/" + sessionId)) await page.goto(pi.baseUrl + "/#/tasks/" + sessionId);
      await page.getByRole("main", { name: "Original card task", exact: true }).waitFor();
      const restored = await pendingPoster();
      await reloadMedia;
      expect(restored?.src).toBe(EXTENSION_CARD_IMAGE_PLACEHOLDER);
      expect(restored?.records).toEqual(narrow);
      expect(restored?.height).toBeGreaterThanOrEqual(narrow[0]![1]);
      expect(await settledHeights()).toEqual(narrow);
      await page.goto(pi.baseUrl + "/#/tasks/" + alternateId);
      await page.getByRole("main", { name: "Task without a card", exact: true }).waitFor();
      await page.locator("iframe.extension-card__poster").waitFor({ state: "detached" });
      releaseImage();
      expect(await settledHeights()).toEqual(narrow);
      expect(await header.getByRole("button", { name: "Verify installed card" }).count()).toBe(0);

      await page.goto(pi.baseUrl + "/#/tasks/" + sessionId);
      const records: import("playwright-core").Response[] = [];
      const dispatchSuffix = "/joko.v1.ExtensionCardService/DispatchTaskShortcut";
      page.on("response", result => { if (result.url().endsWith(dispatchSuffix)) records.push(result); });
      const shortcut = header.getByRole("button", { name: "Verify installed card", exact: true });
      await shortcut.waitFor();
      await closeCompactNavigationDrawer(page);
      await shortcut.focus();
      const before = initialRunCount();
      await shortcut.press("Enter");
      const applied = poster.contentFrame().getByText("Applied once 1", { exact: true });
      await applied.waitFor();
      await shortcut.waitFor({ state: "detached" });
      expect(records).toHaveLength(1);
      const request = fromBinary(ExtensionCardServiceDispatchTaskShortcutRequestSchema, records[0]!.request().postDataBuffer()!);
      const reply = fromBinary(ExtensionCardServiceDispatchTaskShortcutResponseSchema, await records[0]!.body());
      expect(request).toMatchObject({ sessionId, cardId: media.cardId, actionId: "verify", revision: expect.any(String) });
      expect(reply).toMatchObject({ accepted: true, clickId: expect.any(String) });
      expect(reply.clickId.length).toBeGreaterThan(0);
      expect(initialRunCount()).toBe(before);
      expect(await settledHeights()).toEqual(expect.arrayContaining(narrow));
    } finally {
      releaseImage();
      await browser?.close();
      browser = undefined;
      await pi.close();
    }
  }, 90_000);

  mountedIt("can choose a fresh Library location after cancelling a pending location check", async () => {
    fixture = await ExtensionLibrarySystemFixture.start({ webDirectory: resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR")) });
    const manager = await fixture.pair("Library location manager");
    const extension = await installLibraryExtension(fixture, manager);
    browser = await chromium.launch({ executablePath: requiredEnvironment("JOKO_BROWSER_EXECUTABLE"), headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await pairLibraryBrowser(page, fixture, `#/tools?extension=${encodeURIComponent(extension.extensionId)}`);
    const move = page.locator(".extension-library").getByRole("button", { name: /^(?:Move Library|Choose location)$/u });
    await move.click();
    const dialog = page.getByRole("dialog", { name: "Choose a Library location" });
    const input = dialog.locator("input");
    await input.fill(resolve(fixture.rootDirectory, "cancelled"));
    let release!: () => void;
    const held = new Promise<void>(resolveHeld => { release = resolveHeld; });
    const validationUrl = "**/joko.v1.ExtensionService/ValidateExtensionLibraryLocation";
    await page.route(validationUrl, async route => { await held; await route.abort("aborted"); }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest(validationUrl), dialog.getByRole("button", { name: "Check location" }).click()]);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await move.click();
      expect(await input.isEditable()).toBe(true);
    } finally {
      release();
    }
    const candidate = resolve(fixture.rootDirectory, "chosen");
    await input.fill(candidate);
    await dialog.getByRole("button", { name: "Check location" }).click();
    await dialog.getByText("Location verified", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Confirm move" }).click();
    const expected = resolve(candidate, extension.extensionId);
    await page.locator(".extension-library__summary").getByText(expected, { exact: true }).waitFor();
    const overview = await manager.clients.extension.getExtensionLibraryOverview({ extensionId: extension.extensionId, expectedRevision: extension.revision });
    expect(overview.library?.location?.path).toBe(expected);
  }, 60_000);

  mountedIt("runs the injected file and SQLite bridge in wide and narrow Chromium viewports", async () => {
    const executablePath = requiredEnvironment("JOKO_BROWSER_EXECUTABLE");
    const webDirectory = resolve(requiredEnvironment("JOKO_MOUNTED_WEB_DIR"));
    let holdPreview: ((method: string) => Promise<void>) | undefined;
    fixture = await ExtensionLibrarySystemFixture.start({ webDirectory,
      beforePreviewImage: async method => { await holdPreview?.(method); } });
    const manager = await fixture.pair("Mounted Library manager");
    const extension = await installLibraryExtension(fixture, manager);
    await writeLibraryVideo(manager, extension);

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    const browserErrors = observeBrowserErrors(page);
    const libraryCallUrl = `${fixture.baseUrl}/joko.v1.ExtensionService/CallExtensionLibrary`;
    const rejectedLibraryCalls: Array<{ status: number; kind: string | undefined; count: number | undefined; lastParameter: string | undefined }> = [];
    page.on("response", response => {
      if (response.url() !== libraryCallUrl || response.status() < 400) return;
      const bytes = response.request().postDataBuffer();
      const operation = bytes === null ? undefined : fromBinary(CallExtensionLibraryRequestSchema, bytes).call?.operation;
      const statements = operation?.case === "sqlBatch" ? operation.value.statements : undefined;
      const lastParameter = statements?.at(-1)?.parameters[0]?.value;
      rejectedLibraryCalls.push({ status: response.status(), kind: operation?.case, count: statements?.length,
        lastParameter: lastParameter?.case === "integerValue" ? lastParameter.value : undefined });
    });
    await pairLibraryBrowser(page, fixture, `#/extensions/${encodeURIComponent(extension.extensionId)}`);

    const frameElement = page.locator("iframe.extension-main-view-page__frame");
    await frameElement.waitFor({ state: "visible", timeout: 20_000 });
    // The disconnected landing page probes its default local origin before the
    // explicit node pairing completes. From this point onward the mounted
    // product and its Extension surface must remain error-free.
    browserErrors.splice(0);
    const frame = page.frameLocator("iframe.extension-main-view-page__frame");
    const result = frame.locator("#bridge-result");
    const expectedResult = `bridge-ready:mounted-bridge:chromium:${extension.extensionId}`;
    await waitFor(() => result.textContent(), (value) => value === expectedResult, "the mounted Library bridge", 20_000);
    expect(await result.evaluate(element => getComputedStyle(element).paddingTop)).toBe("12px");
    expect(await frame.locator("html").getAttribute("data-bridge-ready")).toBe("true");
    expect(await frame.locator("html").evaluate(() => ({ origin: window.origin, secure: window.isSecureContext })))
      .toEqual({ origin: "null", secure: true });
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await result.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
      .toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await frameElement.waitFor({ state: "visible" });
    const closeNavigation = page.getByLabel("Task navigation").getByRole("button", { name: "Close navigation", exact: true });
    if (await closeNavigation.isVisible()) await closeNavigation.click();
    const narrowRead = await result.evaluate(async () => {
      const library = (window as unknown as Window & {
        readonly joko: {
          readonly library: (operation: unknown) => Promise<Record<string, unknown>>;
        };
      }).joko.library;
      const response = await library({ kind: "read", path: "bridge/result.txt" });
      if (response["ok"] !== true || response["kind"] !== "read" || !(response["content"] instanceof Uint8Array)) {
        return `bridge-error:${String(response["errorCode"] ?? "invalid-response")}`;
      }
      return new TextDecoder().decode(response["content"]);
    });
    expect(narrowRead).toBe("mounted-bridge");
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    expect(await result.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
      .toBeLessThanOrEqual(1);
    expect(rejectedLibraryCalls).toEqual([{ status: 400, kind: "sqlBatch", count: 101, lastParameter: "101" }]);
    const expectedRejection = (error: typeof browserErrors[number]) => error.kind === "console"
      && error.url === libraryCallUrl && error.text === "Failed to load resource: the server responded with a status of 400 (Bad Request)";
    expect(browserErrors.filter(expectedRejection).length).toBeLessThanOrEqual(1);
    expect(browserErrors.filter(error => !expectedRejection(error))).toEqual([]);

    let resumeImageResponse!: () => void;
    const imageResponseGate = new Promise<void>(resolve => { resumeImageResponse = resolve; });
    let requestedMethod: string | undefined;
    holdPreview = async method => {
      requestedMethod = method;
      await imageResponseGate;
    };
    const preview = frame.locator("#preview-image");
    try {
      await frame.getByRole("button", { name: "Show preview" }).click();
      const method = await waitFor(async () => requestedMethod, value => value !== undefined,
        "the server-side preview request", 10_000);
      expect(method).toBe("GET");
      await frame.getByRole("button", { name: "Clear preview" }).click();
      expect(await preview.evaluate(element => element.hasAttribute("src"))).toBe(false);
      resumeImageResponse();
      await waitFor(() => preview.getAttribute("data-resource-received"), value => value === "true",
        "the successful delayed image response", 10_000);
      expect(await preview.getAttribute("src")).toBeNull();
      expect(await preview.evaluate(element => element.hasAttribute("src"))).toBe(false);
    } finally {
      resumeImageResponse();
      holdPreview = undefined;
    }

    const video = await result.evaluate(async () => {
      const element = document.createElement("video");
      element.preload = "none";
      document.body.append(element);
      const blob = await new Promise<Blob>((resolveBlob, reject) => {
        const original = URL.createObjectURL;
        const cleanup = () => { clearTimeout(timer); URL.createObjectURL = original; element.removeEventListener("error", fail); };
        const fail = () => { cleanup(); reject(new Error("The Library video did not load.")); };
        const timer = setTimeout(fail, 20_000);
        element.addEventListener("error", fail, { once: true });
        URL.createObjectURL = value => {
          const url = original.call(URL, value);
          if (value instanceof Blob && value.type === "video/mp4") { cleanup(); resolveBlob(value); }
          return url;
        };
        element.src = "library/clip.mp4";
      });
      const marker = new Uint8Array(await blob.slice(20 * 1024 * 1024, 20 * 1024 * 1024 + 1).arrayBuffer())[0];
      const waitForMedia = (event: string, start: () => void) => new Promise<void>((resolveEvent, reject) => {
        const timer = setTimeout(() => reject(new Error(`Video ${event} timed out.`)), 10_000);
        element.addEventListener(event, () => { clearTimeout(timer); resolveEvent(); }, { once: true });
        start();
      });
      const supported = element.canPlayType('video/mp4; codecs="avc1.42C00A"') !== "";
      if (supported) {
        element.preload = "metadata";
        await waitForMedia("loadedmetadata", () => element.load());
        await waitForMedia("seeked", () => { element.currentTime = 1.25; });
      }
      return { bytes: blob.size, mime: blob.type, marker, supported, time: element.currentTime };
    });
    expect(video).toMatchObject({ bytes: 24 * 1024 * 1024, mime: "video/mp4", marker: 0x53 });
    if (video.supported) expect(video.time).toBeCloseTo(1.25);
    console.info(`Mounted Library video ${video.supported ? "decoded and sought" : "assembled without a supported decoder"}.`);
    expect(browserErrors.filter(error => error.kind === "pageerror")).toEqual([]);
  }, 90_000);
});

async function pairLibraryBrowser(page: Page, fixture: Pick<ExtensionLibrarySystemFixture, "baseUrl" | "anonymous" | "pairingCode">, hash: string): Promise<void> {
  const name = "Mounted Library Web";
  const { challenge } = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: name });
  if (!challenge) throw new Error("Mounted Web pairing returned no challenge.");
  await page.goto(`${fixture.baseUrl}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Add Joko node", exact: true }).click();
  await page.locator("details.device-authorization__manual > summary").click();
  await page.getByLabel("Joko node address").fill(fixture.baseUrl);
  await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
  await page.getByLabel("Device name").fill(name);
  await page.locator("form.pair-form button[type=submit]").click();
}

async function writeLibraryVideo(manager: PairedClient, extension: ExtensionCatalogEntry): Promise<void> {
  const clip = Buffer.alloc(24 * 1024 * 1024);
  SYNTHETIC_VIDEO.copy(clip);
  // Extend the fixture with a legal top-level free box without changing the video samples.
  clip.writeUInt32BE(clip.length - SYNTHETIC_VIDEO.length, SYNTHETIC_VIDEO.length);
  clip.write("free", SYNTHETIC_VIDEO.length + 4, "ascii");
  clip[20 * 1024 * 1024] = 0x53;
  const api = manager.clients.extension;
  const owner = { extensionId: extension.extensionId, expectedRevision: extension.revision };
  const { surface } = await api.openExtensionMainView(owner);
  if (!surface) throw new Error("The video fixture did not receive a main view.");
  try {
    const { library } = await api.openExtensionLibrary({ ...owner, surfaceId: surface.surfaceId });
    if (!library) throw new Error("The video fixture did not receive a Library.");
    const call = async (operation: MessageInitShape<typeof ExtensionLibraryCallSchema>["operation"]) => (await api.callExtensionLibrary({
      sessionId: library.sessionId, call: create(ExtensionLibraryCallSchema, { operation })
    })).result?.result;
    const start = await call({ case: "writeBegin", value: { path: "clip.mp4", totalBytes: BigInt(clip.length), ifNotExists: true } });
    if (start?.case !== "stream") throw new Error("The video fixture did not receive a write stream.");
    const { streamId } = start.value;
    const chunkBytes = 4 * 1024 * 1024;
    for (let offset = 0; offset < clip.length; offset += chunkBytes) {
      await call({ case: "writeChunk", value: { streamId, sequence: offset / chunkBytes, content: clip.subarray(offset, offset + chunkBytes) } });
    }
    expect(await call({ case: "writeCommit", value: { streamId } })).toMatchObject({ case: "write", value: { bytes: BigInt(clip.length) } });
  } finally {
    await api.closeExtensionMainView({ surfaceId: surface.surfaceId });
  }
}

// A synthetic two-second 16 × 16 black H.264 clip, with no audio.
const SYNTHETIC_VIDEO = Buffer.from(`
AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMQbW9vdgAAAGxtdmhkAAAAAAAAAAAA
AAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA
AABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAl90cmFrAAAAXHRraGQAAAADAAAA
AAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAA
AAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAA
AAHXbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZp
ZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABgm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAA
ACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUJzdGJsAAAAtnN0c2QAAAAAAAAA
AQAAAKZhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABDExhdmMg
bGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAALGF2Y0MBQsAK/+EAFWdCwAraewEQAAAD
ABAAAAMAQPEiagEABGjOD8gAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAAvAAAAAAAAAAY
c3R0cwAAAAAAAAABAAAABAAAIAAAAAAYc3RzcwAAAAAAAAACAAAAAQAAAAMAAAAcc3RzYwAAAAAA
AAABAAAAAQAAAAQAAAABAAAAJHN0c3oAAAAAAAAAAAAAAAQAAAAOAAAACQAAAA8AAAAJAAAAFHN0
Y28AAAAAAAAAAQAAA0AAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBw
bAAAAAAAAAAAAAAAAAhpbHN0AAAACGZyZWUAAAA3bWRhdAAAAApliIQ6JigACQLgAAAABUGaIBKl
AAAAC2WIggMomKAALC+AAAAABUGaIBKl
`, "base64");

function observeBrowserErrors(page: Page): { kind: "pageerror" | "console"; text: string; url?: string }[] {
  const errors: ReturnType<typeof observeBrowserErrors> = [];
  page.on("pageerror", (error) => errors.push({ kind: "pageerror", text: error.message }));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push({ kind: "console", text: message.text(), url: message.location().url });
  });
  return errors;
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

function nonBlankEnvironment(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function requiredEnvironment(name: string): string {
  const value = nonBlankEnvironment(name);
  if (value === undefined) throw new Error(`${name} is required for the mounted Extension Library E3.`);
  return value;
}
